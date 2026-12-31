import { call } from "@orpc/server";
import { expect } from "vitest";
import { openAttachment } from "../data/files.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { PLATFORM_TOOLS, procedureOf } from "../platform/tools.ts";
import type { ownerContext } from "../runners/test-support.ts";
import { router } from "./router.ts";

// Every procedure and tool that could tell of a conversation, called with the inputs by which it would, for the tests of
// who reads one. `conversation-readers.test.ts` fails on one that is neither here nor in its lists.

type Context = Awaited<ReturnType<typeof ownerContext>>;
/** What the readers are asked about, and as whom the server runs (`owner`). */
export type Asked = { owner: Context; given: Ids; files: string[] };
export type Ids = {
  agents: string[];
  runs: string[];
  questions: string[];
  artifacts: string[];
  harnessId: string;
  runnerId: string;
  triggers: string[];
  pages?: string[];
  plugins?: string[];
  words: string[];
};

const eachRun = (s: Ids) => s.runs.map((runId) => ({ runId }));
const eachAgent = (s: Ids) => s.agents.map((agentId) => ({ agentId }));
const eachWord = (s: Ids) => s.words.map((query) => ({ query }));
const once = () => [undefined];
const STATES = ["approval", "question", "failed", "paused", "queued", "stopped", "idle", "waiting", "completed", "working"];

/** Every procedure that could tell of a conversation, and any other that takes nothing, with the inputs by which it would. */
/** The days around now, for the reads by range. */
const USAGE_RANGE = () => ({
  from: new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10),
  to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
});

export const READERS: Record<string, (s: Ids) => unknown[]> = {
  "runs.get": eachRun,
  "runs.stream": eachRun,
  "runs.browser": eachRun,
  "runs.access": eachRun,
  "runs.moved": eachRun,
  "runs.agentUpdated": eachRun,
  "runs.instructions": eachRun,
  "runs.list": (s) => [{}, ...eachAgent(s), ...s.triggers.map((triggerId) => ({ triggerId }))],
  "runs.conversations": (s) => [{}, ...eachRun(s), ...eachWord(s), { query: "Clerk" }, ...STATES.map((state) => ({ states: [state] }))],
  "runs.failures": once,
  "notes.list": once,
  "jobs.get": (s) => s.runs.map((id) => ({ id })),
  "jobs.def": eachRun,
  "jobs.consults": eachRun,
  "jobs.helpers": eachRun,
  "jobs.helper": (s) => eachRun(s).map((i) => ({ ...i, helperId: "hlp_x" })),
  "jobs.did": eachRun,
  "jobs.list": (s) => [{}, ...eachAgent(s), ...s.triggers.map((triggerId) => ({ triggerId }))],
  "cases.list": eachAgent,
  "cases.results": eachAgent,
  "cases.forJob": eachRun,
  "artifacts.get": (s) => s.artifacts.map((id) => ({ id })),
  "artifacts.consent": (s) => s.artifacts.map((id) => ({ id })),
  "search.resources": (s) => [...eachWord(s), { query: "Clerk" }],
  assistantCommands: (s) => s.agents.flatMap((agentId) => [{ agentId }, ...s.runs.map((runId) => ({ agentId, runId }))]),
  "tools.setupReadiness": eachRun,
  "questions.list": (s) => [{ status: "all" }, ...s.agents.map((agentId) => ({ status: "all", agentId }))],
  "questions.notices": () => [{ status: "all" }],
  "questions.setups": once,
  "questions.stuck": once,
  "questions.away": () => [{ since: new Date(Date.now() - 7 * 86_400_000), timeZone: "UTC" }],
  "questions.summary": once,
  "questions.count": once,
  "questions.stream": once,
  "memories.list": (s) => [{ scope: "workspace" }, ...s.agents.flatMap((agentId) => ["agent", "person"].map((scope) => ({ scope, agentId })))],
  "memories.mine": once,
  "audit.list": (s) => [
    {},
    ...s.runs.map((jobId) => ({ jobId })),
    ...s.runs.map((resourceId) => ({ resourceType: "job", resourceId })),
    ...s.triggers.map((resourceId) => ({ resourceType: "trigger", resourceId })),
    { action: "memory.written" },
  ],
  "audit.download": (s) => [{}, ...s.runs.map((jobId) => ({ jobId })), { action: "memory.written" }],
  "audit.daily": () => [{ from: "2020-01-01", to: "2020-01-31", timeZone: "UTC" }],
  "agents.list": once,
  "agents.get": (s) => s.agents.map((id) => ({ id })),
  "agents.record": (s) => s.agents.map((agentId) => ({ agentId, timeZone: "UTC" })),
  "agents.chat": eachAgent,
  "agents.closed": once,
  "agents.opening": (s) => s.agents.map((id) => ({ id })),
  "agents.assistant": once,
  "agents.cliRules": (s) => s.agents.map((id) => ({ id })),
  "triggers.list": eachAgent,
  "triggers.get": (s) => s.triggers.map((id) => ({ id })),
  "triggers.closed": once,
  "triggers.forms": (s) => s.triggers.map((id) => ({ id })),
  "workflows.list": once,
  "harnesses.list": once,
  "harnesses.limits": once,
  "harnesses.get": (s) => [{ id: s.harnessId }],
  "runners.list": once,
  "runners.work": (s) => [{ runnerId: s.runnerId }],
  "spending.workspace": once,
  "spending.month": once,
  "spending.prices": once,
  "spending.job": eachRun,
  "spending.agent": eachAgent,
  "spending.trigger": (s) => s.triggers.map((triggerId) => ({ triggerId })),
  "spending.waits": (s) => [
    { subject: { scope: "workspace" } },
    { subject: { scope: "automations" } },
    ...s.agents.map((agentId) => ({ subject: { scope: "agent", agentId } })),
  ],
  "spending.pastJobLimit": () => [{ subject: { scope: "workspace" }, cents: 1 }],
  "spending.mine": () => [USAGE_RANGE()],
  "spending.usage": () => [USAGE_RANGE()],
  "spending.shares": () => [USAGE_RANGE()],
  "spending.periodTotals": (s) => [
    { scope: "workspace" },
    ...s.agents.map((agentId) => ({ scope: "agent", agentId })),
    ...s.triggers.map((triggerId) => ({ scope: "trigger", triggerId })),
  ],
  "workspace.review": once,
  "system.status": once,
  "pages.list": once,
  "pages.versions": (s) => (s.pages ?? []).map((id) => ({ id })),
  "plugins.list": once,
  "plugins.uninstallPreview": (s) => (s.plugins ?? []).map((id) => ({ id })),
  "plugins.conflicts": (s) => s.triggers.map((id) => ({ kind: "trigger", id })),
  "tables.list": once,
  "tools.list": once,
  "tools.closed": once,
  "skills.list": once,
  "push.list": once,
  "onboarding.status": once,
};
/** The tools that are no procedure, with the inputs by which each would tell of a conversation. */
export const TOOL_READERS: Record<string, (s: Ids) => unknown[]> = {
  jobs_show: (s) => s.runs.map((id) => ({ id })),
  questions_list: () => [{}],
  questions_get: (s) => s.questions.map((questionId) => ({ questionId })),
  memory_read: (s) =>
    ["workspace", ...s.agents.flatMap((agentId) => ["agent", "person"].map((scope) => ({ scope, agentId })))].map((w) =>
      w === "workspace" ? { scope: w } : (w as object),
    ),
  setup_readiness: () => [{}],
  // These conversations hold no file: another Job's and a private conversation's are refused in `platform/files-read.test.ts`.
  files_read: () => [{ attachmentId: "att_missing" }],
  // Only files a table's row holds: never a conversation's (`platform/files-search.test.ts`).
  files_search: () => [{ query: "secret" }],
  // The same read as `files_read`'s, refused for another Job's or a private conversation's in `platform/files-save.test.ts`.
  files_save: () => [{ attachmentId: "att_missing" }],
  pages_list: () => [{}],
  pages_get: () => [{ id: "page_missing" }],
  // A skill of the workspace, by its name: no conversation's words.
  skills_read: () => [{ name: "missing" }],
};
/** What each reader gives `as`, by its call: what it answers (a stream's first event), or nothing when it refuses. */
export async function readBy(s: Asked, as: Context) {
  const read = new Map<string, string>();
  for (const [path, inputs] of Object.entries(READERS))
    for (const input of inputs(s.given)) {
      const name = `${path} ${JSON.stringify(input)}`;
      try {
        const out: unknown = await call(procedureOf(router, path) as never, input as never, { context: as as never });
        if (typeof (out as { next?: unknown } | undefined)?.next === "function") {
          const events = out as AsyncGenerator<unknown>;
          read.set(name, JSON.stringify((await events.next()).value));
          await events.return(undefined);
        } else read.set(name, JSON.stringify(out) ?? "");
      } catch (err) {
        // A wrong input would prove nothing.
        expect((err as { code?: string }).code, `${name}: ${String(err)}`).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
      }
    }
  for (const id of s.files) {
    const file = await openAttachment(s.owner.db, s.owner.files, as.ownerId, id);
    if (file) read.set(`file ${id}`, await new Response(file.body as never).text());
  }
  return read;
}

/** What each tool gives the Job `as`. */
export async function readByJob(s: Asked, as: JobIdentity) {
  const read = new Map<string, string>();
  const inputs = { ...TOOL_READERS, ...Object.fromEntries(PLATFORM_TOOLS.flatMap((t) => (READERS[t.path] ? [[t.name, READERS[t.path]!]] : []))) };
  for (const [name, of] of Object.entries(inputs))
    for (const input of of(s.given)) {
      const done = await callPlatformTool(s.owner, as, name, input ?? {});
      expect(JSON.stringify(done), name).not.toContain("Invalid input");
      if (done.ok) read.set(`${name} ${JSON.stringify(input)}`, JSON.stringify(done.output));
    }
  return read;
}

/** The calls whose answer holds one of `texts`. */
export const telling = (read: Map<string, string>, texts: string[]) =>
  [...read].filter(([, out]) => texts.some((text) => out.includes(text))).map(([name]) => name);
