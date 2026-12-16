// The oldest CLIs sessions run on (`MIN_CLAUDE`, `MIN_CODEX`), installed from npm and run through real
// sessions against a stand-in model API. Fails when an SDK update, a new option or a regenerated
// protocol needs a newer CLI: raise the minimum to the first version that passes, with its package's
// hash here (npm's `dist.integrity`). In CI, or with `OLDEST_CLIS=1` on Linux x64: it downloads both CLIs.
// A CLI ignores a setting it doesn't know, so each also runs signed in, with everything that reaches the person's
// account and other sessions turned on, with and without what the runner turns off.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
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

/**
 * A model API answering each request to `path` with `reply(body)`, which gets the requests' bodies in order; `paths` are
 * all those asked for. With `tls`, it is also a proxy that answers for every host itself.
 */
async function modelApi(path: string, reply: (body: string) => string, tls?: { key: string; cert: string }) {
  const bodies: string[] = [];
  const paths: string[] = [];
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const asked = req.url!.split("?")[0]!;
      paths.push(asked);
      if (asked !== path) return void res.writeHead(404).end();
      bodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(reply(body));
    });
  };
  const server = createServer(answer);
  if (tls) {
    const inside = createTlsServer(tls, answer);
    server.on("connect", (_req, socket) => {
      socket.on("error", () => {}).write("HTTP/1.1 200 OK\r\n\r\n");
      inside.emit("connection", socket);
    });
  }
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  return { bodies, paths, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test.skipIf(skip)(`Claude Code ${MIN_CLAUDE}, the oldest accepted, runs the runner's sessions`, { timeout: 300_000 }, async () => {
  const { cwd, home, cli } = await setup(
    await fetch(`https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-${MIN_CLAUDE}.tgz`),
    "EQibNNADnC614QB4rV8UmDoCBdGx43P+yyojwd9ZzzRClQbJivPvudCqKPv0s+mTDNgZrDNE72oaWAGYt/x+bA==",
  );
  const [key, cert] = [join(home, "key.pem"), join(home, "cert.pem")];
  await promisify(execFile)("openssl", [
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=stand-in"],
    ...["-addext", "subjectAltName=DNS:*.anthropic.com,DNS:*.claude.com,DNS:claude.ai"],
  ]);
  // Its first answer writes a file, which the owner allows, the next one starts a subagent; every other one ends the turn.
  const reply = (body: string) => {
    const call = body.includes("Look around.") || !body.includes('"name":"Write"') ? undefined : body.includes('"tool_result"') ? "Agent" : "Write";
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage };
    const input = JSON.stringify(
      call === "Agent"
        ? { description: "Look", prompt: "Look around.", subagent_type: "general-purpose", run_in_background: false }
        : { file_path: join(cwd, "written.txt"), content: "hi" },
    );
    return (
      sse("message_start", { message }) +
      sse("content_block_start", {
        index: 0,
        content_block: call ? { type: "tool_use", id: `toolu_${call}`, name: call, input: {} } : { type: "text", text: "" },
      }) +
      sse("content_block_delta", { index: 0, delta: call ? { type: "input_json_delta", partial_json: input } : { type: "text_delta", text: "Done" } }) +
      sse("content_block_stop", { index: 0 }) +
      sse("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage }) +
      sse("message_stop", {})
    );
  };
  const api = await modelApi("/v1/messages", reply, { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") });
  const skill = join(home, "skill");
  await mkdir(join(skill, ".claude-plugin"), { recursive: true });
  await mkdir(join(skill, "skills", "hello"), { recursive: true });
  await writeFile(join(skill, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "greetings", version: "1.0.0" }));
  await writeFile(join(skill, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Says hello.\n---\nHello.\n");
  /** Runs one session: its events, the first request it made, and the names of the tools offered in any, its subagent's included. `asked` runs while its Write waits for the owner. */
  const run = async (prompt: string, extra: object = {}, deps: ClaudeDeps = {}, asked = async () => {}) => {
    const events: HarnessEvent[] = [];
    const from = api.bodies.length;
    const session = startClaudeSession(
      { ...START, harness: "claude-code", prompt, ...extra },
      cwd,
      (e) => {
        events.push(e);
        if (e.type === "question") void asked().then(() => session.answer(e.questionId, ALLOW));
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
    const tools = api.bodies.slice(from).flatMap((b) => (JSON.parse(b) as { tools?: { name: string }[] }).tools ?? []);
    return { events, body, bodies: api.bodies.slice(from), tools: [...new Set(tools.map((t) => t.name))] };
  };

  const first = await run("/cost of the move");
  expect(await readFile(join(cwd, "written.txt"), "utf8")).toBe("hi");
  expect(first.body).toContain('"name":"mcp__echo__echo"');
  expect(first.bodies.filter((b) => JSON.stringify(JSON.parse(b).messages[0]).includes("Look around."))).toHaveLength(1);
  const beyond = (tool: string) => !tool.startsWith("mcp__") && !CLI_TOOLS.includes(tool);
  expect(first.tools.filter(beyond)).toEqual([]);

  const resumed = await run("And then?", { resumeCliSessionId: first.events.find((e) => e.type === "cli-session")!.cliSessionId }, { pluginRoots: [skill] });
  expect(resumed.body).toContain("/cost of the move");
  expect(resumed.body).toContain("greetings:hello");

  const restricted = await run("Decide.", { restricted: true, jobToken: "dj_test" }, { jobServer: "echo" });
  expect(restricted.tools.sort()).toEqual(["mcp__dispand__submit_outputs", "mcp__echo__echo"]);

  const person = join(cwd, "..", "person");
  const memory = join(person, "projects", cwd.replaceAll(/[^a-zA-Z0-9]/g, "-"), "memory");
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "MEMORY.md"), "From their memory.\n");
  const scopes = ["user:inference", "user:profile", "user:mcp_servers", "user:sessions:claude_code"];
  await writeFile(
    join(person, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "stand-in", refreshToken: "stand-in", expiresAt: Date.now() + 86_400_000, scopes, subscriptionType: "max" },
    }),
  );
  // Their organization and Remote Control's rollout, which the account's API would answer.
  const oauthAccount = { accountUuid: "00000000-0000-4000-8000-000000000001", organizationUuid: "00000000-0000-4000-8000-000000000002" };
  await writeFile(join(person, ".claude.json"), JSON.stringify({ oauthAccount, cachedGrowthBookFeatures: { tengu_ccr_bridge: true } }));
  await writeFile(join(person, "settings.json"), JSON.stringify({ autoMemoryEnabled: true, crossSessionInbound: "accept" }));
  /** What a session gets of the person's account and other sessions: the runner's own, or the same one without what the runner turns off. */
  const reached = async (runners: boolean) => {
    const [from, sockets] = [api.paths.length, await mkdtemp(join(cwd, "..", "s-"))];
    let q: ReturnType<typeof query>;
    const env = {
      ...{ PATH: process.env.PATH, HOME: person, CLAUDE_CONFIG_DIR: person, XDG_RUNTIME_DIR: sockets },
      ...{ HTTPS_PROXY: api.url, NODE_EXTRA_CA_CERTS: cert, ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_ENABLE_CFC: "1" },
    };
    const started: typeof query = ({ prompt, options }) => {
      const { tools: _tools, settings: _settings, extraArgs: _extraArgs, ...rest } = options!;
      return (q = query({ prompt, options: runners ? options : rest }));
    };
    const { events, bodies, tools } = await run("Say hi.", {}, { env, query: started }, async () => {
      const [socket] = await readdir(join(sockets, "cc-socks"));
      const message = { type: "user", message: { role: "user", content: "From another session." } };
      // Closed by the session once it has read the message.
      await once(
        createConnection(join(sockets, "cc-socks", socket!))
          .resume()
          .end(`${JSON.stringify(message)}\n`),
        "close",
      );
      // What a host asks for, which the SDK's types leave out. The stand-in account refuses it.
      await (q as unknown as { enableRemoteControl(on: boolean): Promise<unknown> }).enableRemoteControl(true).catch(() => {});
    });
    // Nothing above was tried unless the session asked.
    expect(events.filter((e) => e.type === "question")).toHaveLength(1);
    return {
      tools: tools.some(beyond),
      browser: tools.some((t) => t.startsWith("mcp__claude-in-chrome__")),
      connectors: api.paths.slice(from).includes("/v1/mcp_servers"),
      remoteControl: api.paths.slice(from).includes("/v1/code/sessions"),
      memory: bodies.some((b) => b.includes("From their memory.")),
      messages: bodies.some((b) => b.includes("From another session.")),
    };
  };
  expect(await reached(false)).toEqual({ tools: true, browser: true, connectors: true, remoteControl: true, memory: true, messages: true });
  expect(await reached(true)).toEqual({ tools: false, browser: false, connectors: false, remoteControl: false, memory: false, messages: false });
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
  const codex = join(cli, "vendor", "x86_64-unknown-linux-musl", "bin", "codex");
  /** Runs one session: its events. */
  const run = async (codexPath: string, codexHome: string) => {
    const events: HarnessEvent[] = [];
    const session = startCodexSession(
      { ...START, harness: "codex", prompt: "Say hi." },
      cwd,
      (e) => {
        events.push(e);
        if (e.type === "question") queueMicrotask(() => session.answer(e.questionId, ALLOW));
      },
      {
        codexPath,
        env: { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome },
        secrets: [],
        mcp: { servers: { echo: { ...ECHO, default_tools_approval_mode: "prompt" } }, env: {} },
      },
    );
    await session.done;
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    return events;
  };
  const events = await run(codex, home);
  expect(events.filter((e) => e.type === "question")).toHaveLength(1);
  expect(JSON.parse(api.bodies[1]!).input.find((i: { type: string }) => i.type === "custom_tool_call_output")).toMatchObject({
    output: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("from the tool") })]),
  });

  const person = join(cwd, "..", "person");
  await mkdir(join(person, "memories"), { recursive: true });
  await writeFile(join(person, "memories", "memory_summary.md"), "From their memory.\n");
  const config = await readFile(join(home, "config.toml"), "utf8");
  await writeFile(
    join(person, "config.toml"),
    `chatgpt_base_url = "${api.url}/backend-api"\n${config}requires_openai_auth = true\n[features]\napps = true\nmemories = true\n`,
  );
  const part = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const token = [{ alg: "none" }, { exp: 4e9, "https://api.openai.com/auth": { chatgpt_account_id: "a", chatgpt_user_id: "u", chatgpt_plan_type: "pro" } }, {}]
    .map(part)
    .join(".");
  const tokens = { id_token: token, access_token: token, refresh_token: "stand-in", account_id: "a" };
  await writeFile(join(person, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens, last_refresh: new Date().toISOString() }));
  // The same Codex, without what the runner turns off.
  const without = join(person, "codex");
  await writeFile(without, `#!/bin/sh\nsed -u 's/"apps":false/"apps":true/; s/"memories":false/"memories":true/' | '${codex}' "$@"\n`, { mode: 0o755 });
  /** What a session gets of the person's account and other sessions. */
  const reached = async (codexPath: string) => {
    const from = [api.paths.length, api.bodies.length];
    await run(codexPath, person);
    return {
      apps: api.paths.slice(from[0]).includes("/backend-api/ps/mcp"),
      memory: api.bodies.slice(from[1]).some((b) => b.includes("From their memory.")),
    };
  };
  expect(await reached(without)).toEqual({ apps: true, memory: true });
  expect(await reached(codex)).toEqual({ apps: false, memory: false });
});
