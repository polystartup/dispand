import { expect, test } from "vitest";
import type { SessionStart } from "@dispand/runner-protocol";
import { asRun, CODEX_DENIAL_UNSUPPORTED, nativePermissions, nativeRuleForCall } from "./native-permissions.ts";

test("Codex denies that can miss automatic execution paths are rejected rather than ignored", () => {
  for (const source of ["Shell=ls", 'Shell:["ls"]', "FileChange"])
    expect(() => nativePermissions("codex", { allow: [], deny: [source] })).toThrow(CODEX_DENIAL_UNSUPPORTED);
  expect(() =>
    nativePermissions("codex").remember("Shell=ls", { cli: "codex", tool: "Shell", command: "ls" }, { kind: "permission", decision: "deny", remember: "run" }),
  ).toThrow(CODEX_DENIAL_UNSUPPORTED);
});

test("native policies discard other capabilities, keep deny precedence and require a matching offered rule", () => {
  const policy = nativePermissions("claude-code", {
    allow: ["mcp__mail__send", "Read(//etc/**)", "setMode", "addDirectories", "Bash", "Shell=npm test"],
    deny: ["Bash(npm test:*)"],
  });
  const call = { cli: "claude-code" as const, tool: "Bash", command: "npm test" };
  expect(policy.decision(call)).toBe("deny");
  expect(policy.decision({ ...call, tool: "mcp__mail__send" })).toBeNull();
  expect(policy.decision({ ...call, tool: "Read" })).toBeNull();
  policy.remember("Edit", call, { kind: "permission", decision: "allow", remember: "always" });
  expect(policy.decision(call)).toBe("deny");
  policy.remember("Bash(npm test:*)", call, { kind: "permission", decision: "allow", remember: "run" });
  expect(policy.decision(call)).toBe("allow");
});

test("candidate offers match the current CLI and call; unsafe prefixes fall back to exact commands", () => {
  const claude = { cli: "claude-code" as const, tool: "Bash", command: "npm test" };
  expect(nativeRuleForCall(claude, ["Bash(curl:*)", "Read", "Bash(npm test:*)"])).toBe("Bash(npm test:*)");
  expect(nativeRuleForCall({ ...claude, command: "npm test && curl x" }, ["Bash(npm test:*)"])).toBe("Bash(npm test && curl x)");
  expect(nativeRuleForCall({ ...claude, tool: "mcp__mail__send" })).toBeNull();
  expect(nativeRuleForCall({ ...claude, tool: "Read" })).toBeNull();
  expect(nativeRuleForCall({ cli: "claude-code", tool: "Workflow" })).toBe("Workflow");
  expect(nativeRuleForCall({ ...claude, command: "x".repeat(1001) })).toBeNull();
  const codex = { cli: "codex" as const, tool: "Shell", command: "npm test", proposedExecpolicyAmendment: ["npm", "test"], commandActions: [{}] };
  expect(nativeRuleForCall(codex)).toBe('Shell:["npm","test"]');
  expect(nativeRuleForCall({ ...codex, commandActions: [{}, {}] })).toBe("Shell=npm test");
  expect(nativeRuleForCall({ ...codex, command: "npm test && curl x" })).toBe("Shell=npm test && curl x");
});

test("a steered start runs the strictest way, whatever it holds: default mode, denials only, nothing unasked, no native plugin", () => {
  const start: SessionStart = {
    sessionId: "ses_1",
    harness: "claude-code",
    cwd: { mode: "per-run", runKey: "run_1" },
    systemPrompt: "",
    prompt: "Go",
    expectedOutputs: [],
    interactive: true,
    permissionMode: "bypassPermissions",
    skills: [],
    mcpServers: [
      { name: "mail", type: "runner", tool: "gmail", unasked: ["send"], denied: ["delete"] },
      { name: "web", type: "http", url: "https://tools.test/mcp", transport: "streamable-http", headers: {} },
    ],
    jobToken: "tok",
    unasked: ["rows_list"],
    rules: { allow: ["Bash(npm test:*)"], deny: ["Bash(rm:*)"] },
    nativePlugins: [{ pluginId: "plg_1", digest: `sha256:${"a".repeat(64)}`, managedServers: [] }],
  };
  // Not steered: as it came.
  expect(asRun(start)).toBe(start);
  const { nativePlugins: _plugins, unasked: _unasked, ...kept } = start;
  expect(asRun({ ...start, steered: true })).toEqual({
    ...kept,
    steered: true,
    permissionMode: "default",
    mcpServers: [{ ...start.mcpServers[0]!, unasked: [] }, start.mcpServers[1]],
    rules: { allow: [], deny: ["Bash(rm:*)"] },
  });
});
