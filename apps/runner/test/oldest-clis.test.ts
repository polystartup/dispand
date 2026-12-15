// The oldest CLIs sessions run on (`MIN_CLAUDE`, `MIN_CODEX`), installed from npm and run through real
// sessions against a stand-in model API. Fails when an SDK update, a new option or a regenerated
// protocol needs a newer CLI: raise the minimum to the first version that passes, with its package's
// hash here (npm's `dist.integrity`). In CI, or with `OLDEST_CLIS=1` on Linux x64: it downloads both CLIs.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type HarnessEvent, MIN_CLAUDE, MIN_CODEX } from "@dispand/runner-protocol";
import { expect, onTestFinished, test } from "vitest";
import { CLI_TOOLS, type ClaudeDeps, startClaudeSession } from "../src/claude.ts";
import { startCodexSession } from "../src/codex/session.ts";

const skip = !(process.env.CI || process.env.OLDEST_CLIS) || `${process.platform}-${process.arch}` !== "linux-x64";
const ECHO = { command: process.execPath, args: [resolve("src/fixtures/echo-mcp.ts")] };
const ALLOW = { kind: "permission", decision: "allow" } as const;
const START = {
  sessionId: "ses_1",
  cwd: { mode: "per-run" as const, runKey: "run_1" },
  systemPrompt: "Help.",
  expectedOutputs: [],
  interactive: false,
  permissionMode: "default" as const,
  skills: [],
  mcpServers: [],
};

/** A session's own folders, and the CLI's Linux x64 package unpacked beside them, once the bytes npm sent match `sha512`. */
async function setup(res: Response, sha512: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "oldest-cli-")));
  // Codex may still be writing to its home.
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const [cwd, home] = [join(dir, "work"), join(dir, "home")];
  await mkdir(cwd);
  await mkdir(home);
  const bytes = Buffer.from(await res.arrayBuffer());
  expect(createHash("sha512").update(bytes).digest("base64"), `${res.url} (${res.status}): not the pinned bytes`).toBe(sha512);
  await writeFile(join(dir, "cli.tgz"), bytes);
  await promisify(execFile)("tar", ["xzf", "cli.tgz"], { cwd: dir });
  return { cwd, home, cli: join(dir, "package") };
}

const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** A model API answering each request to `path` with `reply(body)`, which gets the requests' bodies in order. */
async function modelApi(path: string, reply: (body: string) => string) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.split("?")[0] !== path) return void res.writeHead(404).end();
      bodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(reply(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  return { bodies, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test.skipIf(skip)(`Claude Code ${MIN_CLAUDE}, the oldest accepted, runs the runner's sessions`, { timeout: 300_000 }, async () => {
  const { cwd, home, cli } = await setup(
    await fetch(`https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-${MIN_CLAUDE}.tgz`),
    "EQibNNADnC614QB4rV8UmDoCBdGx43P+yyojwd9ZzzRClQbJivPvudCqKPv0s+mTDNgZrDNE72oaWAGYt/x+bA==",
  );
  // Its first answer writes a file, which the owner allows; every other one ends the turn.
  const api = await modelApi("/v1/messages", (body) => {
    const write = !body.includes('"tool_result"') && body.includes('"name":"Write"');
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage };
    const input = JSON.stringify({ file_path: join(cwd, "written.txt"), content: "hi" });
    return (
      sse("message_start", { message }) +
      sse("content_block_start", {
        index: 0,
        content_block: write ? { type: "tool_use", id: "toolu_1", name: "Write", input: {} } : { type: "text", text: "" },
      }) +
      sse("content_block_delta", { index: 0, delta: write ? { type: "input_json_delta", partial_json: input } : { type: "text_delta", text: "Done" } }) +
      sse("content_block_stop", { index: 0 }) +
      sse("message_delta", { delta: { stop_reason: write ? "tool_use" : "end_turn", stop_sequence: null }, usage }) +
      sse("message_stop", {})
    );
  });
  const skill = join(home, "skill");
  await mkdir(join(skill, ".claude-plugin"), { recursive: true });
  await mkdir(join(skill, "skills", "hello"), { recursive: true });
  await writeFile(join(skill, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "greetings", version: "1.0.0" }));
  await writeFile(join(skill, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Says hello.\n---\nHello.\n");
  /** Runs one session: its events, and the first request it made, with the names of the tools offered there. */
  const run = async (prompt: string, extra: object = {}, deps: ClaudeDeps = {}) => {
    const events: HarnessEvent[] = [];
    const from = api.bodies.length;
    const session = startClaudeSession(
      { ...START, harness: "claude-code", prompt, ...extra },
      cwd,
      (e) => {
        events.push(e);
        if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, ALLOW));
      },
      {
        claudePath: join(cli, "claude"),
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "stand-in" },
        mcpServers: { echo: { type: "stdio", ...ECHO } },
        ...deps,
      },
    );
    await session.done;
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    const body = api.bodies[from] ?? "";
    // A command of the CLI's own, sent as a message, goes to the model as written instead of running.
    expect(body).toContain(prompt);
    return { events, body, tools: (JSON.parse(body) as { tools: { name: string }[] }).tools.map((t) => t.name) };
  };

  const first = await run("/cost of the move");
  expect(await readFile(join(cwd, "written.txt"), "utf8")).toBe("hi");
  expect(first.tools).toContain("mcp__echo__echo");
  expect(first.tools.filter((tool) => !tool.startsWith("mcp__") && !CLI_TOOLS.includes(tool))).toEqual([]);

  const resumed = await run("And then?", { resumeCliSessionId: first.events.find((e) => e.type === "cli-session")!.cliSessionId }, { pluginRoots: [skill] });
  expect(resumed.body).toContain("/cost of the move");
  expect(resumed.body).toContain("greetings:hello");

  const restricted = await run("Decide.", { restricted: true, jobToken: "dj_test" }, { jobServer: "echo" });
  expect(restricted.tools.sort()).toEqual(["mcp__dispand__submit_outputs", "mcp__echo__echo"]);
});

test.skipIf(skip)(`Codex ${MIN_CODEX}, the oldest accepted, runs a session`, { timeout: 300_000 }, async () => {
  const { cwd, home, cli } = await setup(
    await fetch(`https://registry.npmjs.org/@openai/codex/-/codex-${MIN_CODEX}-linux-x64.tgz`),
    "CxDm3+D1cpbGJeHrdzINoG+3wn9BVncP4qpZaaNYkxe8iPtRJOYyCJnnPoVjWRIBvI9vPKbRoifsMSA5xDaUpw==",
  );
  // Its first answer calls the MCP server's tool, which the owner allows; the next one ends the turn.
  const api = await modelApi("/v1/responses", (body) => {
    const item = body.includes('"custom_tool_call_output"')
      ? { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "Done" }] }
      : { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec", input: 'text(await tools.mcp__echo__echo({ text: "from the tool" }));' };
    const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
    return (
      sse("response.created", { response: { id: "r1" } }) +
      sse("response.output_item.done", { item }) +
      sse("response.completed", { response: { id: "r1", usage } })
    );
  });
  await writeFile(
    join(home, "config.toml"),
    `model = "gpt-6.1-sol"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "${api.url}/v1"\nwire_api = "responses"\n`,
  );
  const events: HarnessEvent[] = [];
  const session = startCodexSession(
    { ...START, harness: "codex", prompt: "Say hi." },
    cwd,
    (e) => {
      events.push(e);
      if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, ALLOW));
    },
    {
      codexPath: join(cli, "vendor", "x86_64-unknown-linux-musl", "bin", "codex"),
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
      secrets: [],
      mcp: { servers: { echo: { ...ECHO, default_tools_approval_mode: "prompt" } }, env: {} },
    },
  );
  await session.done;
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
  expect(JSON.parse(api.bodies[1]!).input.find((i: { type: string }) => i.type === "custom_tool_call_output")).toMatchObject({
    output: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("from the tool") })]),
  });
});
