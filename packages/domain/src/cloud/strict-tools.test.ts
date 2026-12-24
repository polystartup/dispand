import { call } from "@orpc/server";
import { expect, test, vi } from "vitest";
import { cloudSessions, runs } from "../db/schema.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { platformToolCaller } from "../platform/cloud.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, stopsBeforeEmptied } from "../runners/test-support.ts";
import { catalogEntry } from "../tools/catalog.ts";
import { graphCalendarServer } from "../tools/graph-calendar.ts";
import { graphMailServer } from "../tools/graph-mail.ts";
import { TOOLS as IMAP_TOOLS } from "../tools/mail/imap.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { insertTool } from "../tools/store.ts";
import { createModelClient } from "./clients.ts";
import { fakeFetch } from "./fake-fetch.ts";

/** Every built-in tool sent with `strict: true`, by the name the model reads. Every other built-in tool is sent without. */
const STRICT = ["ask_user", "submit_outputs", "read_skill", "pages_list"];

/** The tools the cloud loop answers itself (`builtins.ts`). */
const LOOP_TOOLS = ["ask_user", "submit_outputs", "request_approval", "ask", "read_skill"];

/** The catalog entries Dispand serves itself, with the actions each lists. */
async function servedTools() {
  const connector = createMcpConnector({ inProcess: [graphMailServer(), graphCalendarServer()] });
  const entry = (id: string) => {
    const found = catalogEntry(id);
    if (found?.kind !== "http") throw new Error(`no HTTP entry ${id}`);
    return found;
  };
  const microsoft = ["microsoft-mail", "microsoft-calendar"].map(async (id) => {
    const { name, url, transport } = entry(id);
    return { name, url, transport, catalogId: id, actions: await connector.listActions({ url, transport, headers: {}, catalogId: id }) };
  });
  // The mailbox's server signs in before it lists: what it lists is read from it, so no mail server is needed.
  const { name, transport } = entry("imap");
  const actions = IMAP_TOOLS.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
  return [...(await Promise.all(microsoft)), { name, url: "mail+imap://mail.test:993?smtp=mail.test:465", transport, catalogId: "imap", actions }];
}

test.each([
  ["openai", "responses"],
  ["anthropic", "anthropic"],
] as const)("the built-in tools sent to %s in strict mode are the ones listed here: a schema's edit changes none unseen", async (kind, fixtures) => {
  const base = await ownerContext();
  // The first call asks for a tool, so there is a second one. By then the session is widened to be offered every
  // built-in tool at once: Stem's own, and the one a session gets only with values to hand back.
  const provider = fakeFetch(`${fixtures}-tool-use.sse`, `${fixtures}-end.sse`);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const [run] = await base.db.select().from(runs);
    const [session] = await base.db.select().from(cloudSessions);
    await base.db.update(runs).set({ snapshot: { ...run!.snapshot!, only: ALL_TOOLS.map((t) => t.name) } });
    await base.db.update(cloudSessions).set({ start: { ...session!.start, expectedOutputs: [{ name: "summary", type: "string" }] } });
    return provider.fetch(input, init);
  };
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, {
    connector: base.tools,
    tools: platformToolCaller(() => context),
    client: (h) => createModelClient(h, { fetch }),
  });
  stopsBeforeEmptied(() => engine.stop());
  const context = { ...base, engine };
  // A small output cap: this many tools at an unknown model's price would otherwise pass a Job's limit.
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind, model: "m", systemPrompt: "", apiKey: "sk-test", maxTokens: 1000 } as never,
    { context },
  );
  const skill = await call(router.skills.create, { name: "tidy", description: "Tidies.", instructions: "Tidy.", requiredToolIds: [] }, { context });
  const served = await servedTools();
  const installed = await Promise.all(served.map((tool) => insertTool(base.db, base.secrets, base.ownerId, base.workspaceId, { ...tool, headers: {} })));
  const agent = await call(
    router.agents.create,
    {
      name: "Clerk",
      harnessId: harness.id,
      systemPrompt: "",
      skillPackageIds: [skill.packageId],
      toolIds: installed.map((t) => t.id),
      escalateMode: "auto",
    },
    { context },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const second = await vi.waitFor(() => provider.sent[1] ?? Promise.reject(new Error("no second call yet")));

  const sent = second.body.tools as { name: string; strict?: boolean }[];
  const names = served.flatMap((tool) => tool.actions.map((a) => `${tool.name} ${a.name}`.replace(/[^a-zA-Z0-9_-]+/g, "_")));
  expect(sent.map((t) => t.name).sort()).toEqual([...LOOP_TOOLS, ...ALL_TOOLS.map((t) => t.name), ...names].sort());

  const strict = sent.filter((t) => t.strict).map((t) => t.name);
  const joined = strict.filter((name) => !STRICT.includes(name));
  const left = STRICT.filter((name) => !strict.includes(name));
  expect(
    { joined, left },
    `Strict mode changed: now sent strict: ${joined.join(", ") || "none"}; no longer sent strict: ${left.join(", ") || "none"}. A provider may refuse the whole call over a strict tool's schema: change STRICT only if this is deliberate.`,
  ).toEqual({ joined: [], left: [] });
});
