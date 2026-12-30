// The real Codex: in CI the one the runner's images install (`clis`), so the pull request that updates it fails on a tool
// nobody has classified; elsewhere this machine's (skipped without one ≥ RESTRICTED_MIN_CODEX; run it again after every
// Codex update). What a session's model is offered, read from the requests Codex sends to a stand-in Responses API, and,
// restricted, what its file tool does and what its code-mode isolate can reach. Each runs signed out, as in a worker, and
// signed in with a stand-in ChatGPT account, which adds tools; those of an account's apps never show here:
// `config.test.ts` holds that their switch is off. And the types of item it reports, each named in `session.ts` `ITEM_TOOLS`,
// with its calls to its subagents in `SUBAGENT_CALLS`.
import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, expect, test } from "vitest";
import { atLeast } from "@dispand/runner-protocol";
import { connectTools, type SessionTools } from "../sandbox/tools.ts";
import { type CodexSessionStart, ITEM_TOOLS, startCodexSession, SUBAGENT_CALLS } from "./session.ts";
import { RESTRICTED_MIN_CODEX } from "./version.ts";

/** The Codex the images install, in a folder of its own. */
async function imagesCodex() {
  const dir = await mkdtemp(join(tmpdir(), "codex-clis-"));
  afterAll(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  await cp(resolve("clis"), dir, { recursive: true });
  await promisify(execFile)("npm", ["ci", "--ignore-scripts"], { cwd: dir });
  return join(dir, "node_modules", ".bin", "codex");
}

function machinesCodex() {
  try {
    const path = execFileSync("sh", ["-c", "command -v codex"], { encoding: "utf8" }).trim();
    return atLeast(/(\d+\.\d+\.\d+)/.exec(execFileSync(path, ["--version"], { encoding: "utf8" }))?.[1], RESTRICTED_MIN_CODEX) ? path : undefined;
  } catch {
    return undefined;
  }
}

const codexPath = process.env.CI ? await imagesCodex() : machinesCodex();

const made: string[] = [];
afterEach(async () => {
  // Codex may still be filling its plugin cache as it stops: try again until it has.
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** What the model may reach in a restricted session, besides code mode's own `exec` and `wait`. */
const ALLOWED = [
  "apply_patch",
  "clock__curr_time",
  "list_mcp_resource_templates",
  "list_mcp_resources",
  "read_mcp_resource",
  "submit_outputs",
  "mcp__job__echo",
];
/**
 * What an ordinary session's model may have besides, each tool staying inside the session: files, shell, web search,
 * goals, its own subagents, image generation, and asking its person. Codex takes no list of what is allowed, so a tool
 * that isn't here fails the test below: add it if it stays inside the session, else turn it off in `config.ts` `OUTSIDE`.
 */
const INSIDE = [
  ...ALLOWED,
  "request_approval",
  "exec_command",
  "write_stdin",
  "view_image",
  "web_search",
  // Added by a ChatGPT account, the one that pays for the model.
  "image_gen__imagegen",
  "sleep",
  // Names differ by version: 0.177 prefixes some with their group.
  ...["create_goal", "get_goal", "update_goal"].flatMap((name) => [name, `goals__${name}`]),
  "request_user_input",
  "message_user__request_user_input",
  "request_user_input_async",
  // Codex's subagents, in this session's own thread tree.
  "list_agent_models",
  "spawn_agent",
  "list_agents",
  "send_message",
  "followup_task",
  "interrupt_agent",
  "wait_agent",
  // The machine user's own MCP server: the tool policy asks at each call.
  "mcp__mine__echo",
];
const LIST = "text(JSON.stringify(ALL_TOOLS.map((t) => t.name)));";
const PROBE =
  LIST +
  '\ntry { await tools.apply_patch("*** Begin Patch\\n*** Add File: probe.txt\\n+hi\\n*** End Patch\\n"); text("written"); } catch (e) { text(String(e)); }\ntext("net:" + typeof fetch + "/" + typeof XMLHttpRequest + "/" + typeof WebSocket + "/" + typeof require + "/" + typeof process);';

type Tool = { type: string; name?: string; tools?: Tool[] };
const names = (tools: Tool[]): string[] => tools.flatMap((t) => (t.tools ? names(t.tools) : [t.name ?? t.type]));

/** A session on the real Codex whose model runs `probe`, then ends: the requests Codex made. */
async function requests(probe: string, restricted: boolean, signedIn: boolean, sessionTools?: SessionTools) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-restricted-")));
  made.push(dir);
  const cwd = join(dir, "work");
  await mkdir(cwd);
  // The model's first answer runs the probe in code mode, its second ends the turn.
  const bodies: { tools?: Tool[]; input: { type: string; tools?: Tool[]; output?: unknown }[] }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
      bodies.push(JSON.parse(body));
      const n = bodies.length;
      const item =
        n === 1
          ? { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec", input: probe }
          : { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: "Done" }] };
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        event("response.created", { response: { id: `r${n}` } }) +
          event("response.output_item.done", { item }) +
          event("response.completed", {
            response: { id: `r${n}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } },
          }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  // A Codex home of its own: the stand-in provider, and a server of the user's that must stay off.
  const home = join(dir, "codex-home");
  await mkdir(home);
  await writeFile(
    join(home, "config.toml"),
    `model = "gpt-6.1-sol"\nmodel_provider = "mock"\nchatgpt_base_url = "http://127.0.0.1:${port}/backend-api"\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = ${signedIn}\n[mcp_servers.mine]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(resolve("src/fixtures/echo-mcp.ts"))}]\n`,
  );
  // Signed in with a ChatGPT account, which adds tools of its own.
  const part = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const token = [{ alg: "none" }, { exp: 4e9, "https://api.openai.com/auth": { chatgpt_account_id: "a", chatgpt_user_id: "u", chatgpt_plan_type: "pro" } }, {}]
    .map(part)
    .join(".");
  const tokens = { id_token: token, access_token: token, refresh_token: "stand-in", account_id: "a" };
  if (signedIn) await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens, last_refresh: new Date().toISOString() }));
  const start: CodexSessionStart = {
    sessionId: "ses_1",
    harness: "codex",
    cwd: { mode: "per-run", runKey: "run_1" },
    systemPrompt: "Decide.",
    prompt: "Decide.",
    expectedOutputs: [],
    interactive: false,
    permissionMode: "default",
    skills: [],
    mcpServers: [],
    ...(restricted ? { restricted, jobToken: "dj_test" } : {}),
  };
  try {
    const session = startCodexSession(start, cwd, () => {}, {
      codexPath: codexPath!,
      env: { ...process.env, CODEX_HOME: home },
      secrets: [],
      jobServer: "job",
      ...(sessionTools ? { sessionTools } : {}),
      mcp: { servers: { job: { command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")], default_tools_approval_mode: "prompt" } }, env: {} },
    });
    await session.done;
  } finally {
    server.close();
  }
  expect(bodies.length).toBeGreaterThanOrEqual(2);
  const offered = names([...(bodies[0]!.tools ?? []), ...bodies[0]!.input.flatMap((i) => (i.type === "additional_tools" ? (i.tools ?? []) : []))]);
  const texts = (bodies[1]!.input.find((i) => i.type === "custom_tool_call_output")?.output ?? []) as { text?: string }[];
  const all = JSON.parse(texts.find((t) => t.text?.startsWith("["))!.text!) as string[];
  return { offered: offered.filter((name) => !["exec", "wait"].includes(name)), all, texts };
}

test.skipIf(!codexPath)("every type of item the real Codex reports goes out as a tool call or is left out by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-items-"));
  made.push(dir);
  const env = { ...process.env, CODEX_HOME: dir };
  await promisify(execFile)(codexPath!, ["app-server", "generate-ts", "--experimental", "--out", dir], { env });
  const types = [...(await readFile(join(dir, "v2", "ThreadItem.ts"), "utf8")).matchAll(/"type": "(\w+)"/g)].map((m) => m[1]!);
  expect(types).toContain("webSearch");
  expect(types.filter((type) => !(type in ITEM_TOOLS))).toEqual([]);
  for (const [file, known] of [
    ["CollabAgentTool", "spawnAgent"],
    ["SubAgentActivityKind", "started"],
  ] as const) {
    const calls = [...(await readFile(join(dir, "v2", `${file}.ts`), "utf8")).matchAll(/"(\w+)"/g)].map((m) => m[1]!);
    expect(calls).toContain(known);
    expect(calls.filter((call) => !(call in SUBAGENT_CALLS))).toEqual([]);
  }
});

const ACCOUNTS = [
  ["signed out", false],
  ["signed in", true],
] as const;

test.skipIf(!codexPath).each(ACCOUNTS)("an ordinary session on the real Codex, %s, offers only tools known to stay inside it", async (_, signedIn) => {
  const { offered, all } = await requests(LIST, false, signedIn);
  expect([...offered, ...all].filter((name) => !INSIDE.includes(name))).toEqual([]);
  expect(all).toEqual(expect.arrayContaining(["exec_command", "apply_patch", "mcp__job__echo"]));
  expect(all.includes("image_gen__imagegen")).toBe(signedIn);
});

test.skipIf(!codexPath).each(ACCOUNTS)(
  "an ordinary session in a worker on the real Codex, %s, whose helpers get its tools, offers only tools known to stay inside it",
  async (_, signedIn) => {
    const sessionTools = await connectTools(
      { tools: { type: "stdio", command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] } },
      async () => fetch,
    );
    try {
      const { offered, all } = await requests(LIST, false, signedIn, sessionTools);
      expect([...offered, ...all].filter((name) => !INSIDE.includes(name) && name !== "tools__echo")).toEqual([]);
      // Codex's second helpers (`HELPER_TOOLS`), and the session's own tools.
      expect(offered).toContain("followup_task");
      expect(all).toContain("tools__echo");
    } finally {
      await sessionTools.close();
    }
  },
);

test.skipIf(!codexPath).each(ACCOUNTS)(
  "a restricted session on the real Codex, %s, offers only the Job's tools, and apply_patch reaches no file",
  async (_, signedIn) => {
    const { offered, all, texts } = await requests(PROBE, true, signedIn);
    expect(offered.filter((name) => !ALLOWED.includes(name))).toEqual([]);
    const output = JSON.stringify(texts);
    expect(all.filter((name) => !ALLOWED.includes(name))).toEqual([]);
    expect(all).toEqual(expect.arrayContaining(["submit_outputs", "mcp__job__echo"]));
    expect(output).toMatch(/No (usable )?execution environment/);
    expect(output).not.toContain("written");
    // Code mode's isolate itself: no network or Node API.
    expect(output).toContain("net:undefined/undefined/undefined/undefined/undefined");
  },
);
