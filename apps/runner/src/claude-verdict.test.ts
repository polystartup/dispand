// `toolVerdict`: the one ordered verdict both of Claude Code's permission phases follow, over
// every permission mode and every answer of the tool policy, the file boundary and native rules.
import { ClaudePermissionMode, TOOL_TEXTS } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { PROTECTED_DENIAL, READ_ASK, READ_DENIAL } from "./boundary.ts";
import { PERSONAL_WEB_FETCH, type ToolVerdict, toolVerdict, WORKFLOW_SCRIPT_ONLY } from "./claude.ts";
import { TOOL_DISABLED } from "./tool-policy.ts";
import { asRun } from "./native-permissions.ts";

type Decision = "allow" | "deny" | "ask" | "n/a";
type Facts = {
  /** What the tool policy says (`check`); by default what it says of any tool but an agent's: ask, or allow in bypass. */
  policy?: "allow" | "ask" | { deny: string };
  edit?: Decision;
  read?: Decision;
  native?: "allow" | "deny" | null;
  /** Whether the session offers `ask`. */
  asks?: boolean;
  /** Whether the turn's approval request, if any, was approved. */
  approved?: boolean;
};

const MODES = ClaudePermissionMode.options;

const context = (mode: (typeof MODES)[number], facts: Facts = {}, steered = false): Parameters<typeof toolVerdict>[0] => ({
  start: { permissionMode: mode, ...(steered ? { steered: true as const } : {}) },
  tools: {
    check: () => facts.policy ?? (mode === "bypassPermissions" ? "allow" : "ask"),
    decide: () => Promise.reject(new Error("not a verdict's")),
  },
  boundary: { editDecision: () => facts.edit ?? "n/a", readDecision: () => facts.read ?? "n/a", sessionUpdates: () => [] },
  native: { decision: () => facts.native ?? null, remember: () => {} },
  ask: () => Promise.reject(new Error("not a verdict's")),
  asks: facts.asks ?? true,
  expectApproval: () => {},
  turnApproved: async () => facts.approved ?? true,
  isRelayed: (name) => name.startsWith("mcp__relayed__"),
});
const verdict = (mode: (typeof MODES)[number], name: string, facts: Facts = {}, steered = false, input: Record<string, unknown> = {}): Promise<ToolVerdict> =>
  toolVerdict(context(mode, facts, steered), name, input, "/work");

const deny = (reason: string): ToolVerdict => ({ decision: "deny", reason });
const ALLOW: ToolVerdict = { decision: "allow" };
const NATIVE_DENIAL = "This native CLI rule is denied for this session.";
const SHELL_ASK = "Dispand asks the owner about every shell command.";
const OUTSIDE_TOOL = "This tool reaches outside the session, or isn't one Dispand knows: it is off here.";
const OUTSIDE_AGENT = "A subagent runs inside this session: leave isolation out, or use worktree.";
const MCP_ASK = "Dispand asks the owner about every MCP tool call.";

/**
 * Each row: a call and what is known of it, then its verdict in every mode, or in bypass and in
 * the others when they differ. The rows go down the verdict's order: each one's answer beats
 * every row below it.
 */
const ROWS: [string, string, Facts, ToolVerdict | { bypass: ToolVerdict; others: ToolVerdict }][] = [
  // 1. A turn whose approval request was denied runs nothing else, whatever would allow it.
  ["a call after a denied approval", "Read", { approved: false, read: "allow" }, deny(TOOL_TEXTS.notRunAfterDenial)],
  ["an MCP call after a denied approval", "mcp__srv__act", { approved: false, policy: "allow" }, deny(TOOL_TEXTS.notRunAfterDenial)],
  ["another approval request after a denied one", "mcp__dispand__request_approval", { approved: false }, { decision: "cli", then: "allow" }],
  // 2. The tool policy's refusals, before anything that would let the call through.
  ["a disabled action", "mcp__srv__act", { policy: { deny: TOOL_DISABLED } }, deny(TOOL_DISABLED)],
  ["a disabled relayed action", "mcp__relayed__act", { policy: { deny: TOOL_DISABLED } }, deny(TOOL_DISABLED)],
  ["a runner tool's protected argument", "mcp__srv__act", { policy: { deny: PROTECTED_DENIAL } }, deny(PROTECTED_DENIAL)],
  // 3. Dispand's own tools: the CLI's word, and allowed if it asks.
  ["submit_outputs", "mcp__dispand__submit_outputs", {}, { decision: "cli", then: "allow" }],
  ["request_approval", "mcp__dispand__request_approval", {}, { decision: "cli", then: "allow" }],
  ["ask, offered", "mcp__dispand__ask", { asks: true }, { decision: "cli", then: "allow" }],
  ["ask, not offered", "mcp__dispand__ask", { asks: false }, { bypass: { decision: "cli", then: "allow" }, others: { decision: "cli", then: "tool" } }],
  // 4. A relayed tool: the relay decides at the call.
  ["a relayed tool", "mcp__relayed__act", { policy: "ask" }, ALLOW],
  // 5. Any other MCP call: one question each, whatever a rule says; one the policy allows is the CLI's, then the policy's.
  ["an MCP call the policy asks about", "mcp__srv__act", { policy: "ask" }, { decision: "ask", reason: MCP_ASK, question: "mcp" }],
  ["an MCP call the policy allows", "mcp__srv__act", { policy: "allow" }, { decision: "cli", then: "mcp" }],
  // 5b. A tool of the CLI's that reaches outside the session, or that nobody has classified: no rule or bypass lets it run.
  ...["ListAgents", "SendMessage", "RemoteTrigger", "CronCreate", "PushNotification", "Artifact", "Workflow", "AddedByALaterVersion"].map(
    (name): (typeof ROWS)[number] => [name, name, { native: "allow", read: "allow" }, deny(OUTSIDE_TOOL)],
  ),
  // 6. The file boundary's refusals and allowed reads.
  ["an edit outside the folder", "Edit", { edit: "deny", native: "allow" }, deny(PROTECTED_DENIAL)],
  ["a read outside the allowlist", "Read", { read: "deny" }, deny(READ_DENIAL)],
  ["a read inside the allowlist", "Read", { read: "allow" }, ALLOW],
  // 7. A native rule's denial, even where the boundary can't tell.
  ["a command a native rule denies", "Bash", { native: "deny" }, deny(NATIVE_DENIAL)],
  ["an unplain edit a native rule denies", "Edit", { edit: "ask", native: "deny" }, deny(NATIVE_DENIAL)],
  // 8. A path the boundary can't decide on: the owner, never a rule or bypass.
  ["an unplain edit a native rule allows", "Edit", { edit: "ask", native: "allow" }, { decision: "ask", reason: READ_ASK, question: "unsure" }],
  ["an LSP call", "LSP", { read: "ask" }, { decision: "ask", reason: READ_ASK, question: "unsure" }],
  // 9. AskUserQuestion: the owner's choices.
  ["AskUserQuestion", "AskUserQuestion", {}, { decision: "cli", then: "choices" }],
  // 10. A native rule's allowance.
  ["a command a native rule allows", "Bash", { native: "allow" }, ALLOW],
  ["an edit in the folder a native rule allows", "Edit", { edit: "allow", native: "allow" }, ALLOW],
  // 11. Every shell command goes to the owner outside bypass; 12. bypass, then the CLI's mode.
  ["a command", "Bash", {}, { bypass: { decision: "cli", then: "allow" }, others: { decision: "ask", reason: SHELL_ASK, question: "tool" } }],
  ["an edit in the folder", "Edit", { edit: "allow" }, { bypass: { decision: "cli", then: "allow" }, others: { decision: "cli", then: "tool" } }],
  ["a fetch", "WebFetch", {}, { bypass: { decision: "cli", then: "allow" }, others: { decision: "cli", then: "tool" } }],
  ["any other tool", "TodoWrite", {}, { bypass: { decision: "cli", then: "allow" }, others: { decision: "cli", then: "tool" } }],
];

test("modes and rows: every permission mode is covered, and every row is told apart", () => {
  expect(MODES).toEqual(["default", "acceptEdits", "plan", "bypassPermissions"]);
  expect(new Set(ROWS.map(([name]) => name)).size).toBe(ROWS.length);
});

test.each(ROWS.flatMap(([name, tool, facts, expected]) => MODES.map((mode) => [name, mode, tool, facts, expected] as const)))(
  "%s, in %s",
  async (_name, mode, tool, facts, expected) => {
    const want = "bypass" in expected ? (mode === "bypassPermissions" ? expected.bypass : expected.others) : expected;
    expect(await verdict(mode, tool, facts)).toEqual(want);
  },
);

test("the policy is read after the turn's approval is known: a narrowing that came meanwhile counts", async () => {
  let disabled = false;
  const decided = toolVerdict(
    {
      start: { permissionMode: "default" },
      tools: { check: () => (disabled ? { deny: TOOL_DISABLED } : "ask"), decide: () => Promise.reject(new Error("unused")) },
      boundary: { editDecision: () => "n/a", readDecision: () => "n/a", sessionUpdates: () => [] },
      native: { decision: () => null, remember: () => {} },
      ask: () => Promise.reject(new Error("unused")),
      asks: true,
      expectApproval: () => {},
      turnApproved: () => new Promise((resolve) => setTimeout(() => resolve(true), 10)),
      isRelayed: () => false,
    },
    "mcp__srv__act",
    {},
    null,
  );
  disabled = true;
  expect(await decided).toEqual(deny(TOOL_DISABLED));
});

test.each(["Agent", "Task"])(
  "a subagent (%s) runs inside the session: one sent to the cloud, or anywhere later versions add, is refused in every mode",
  async (name) => {
    for (const mode of MODES) {
      for (const isolation of ["remote", "somewhere-new"]) {
        expect(await verdict(mode, name, { native: "allow" }, false, { isolation })).toEqual(deny(OUTSIDE_AGENT));
      }
      for (const input of [{}, { isolation: "worktree" }]) expect(await verdict(mode, name, {}, false, input)).toMatchObject({ decision: "cli" });
    }
  },
);

test("SendMessage and Workflow are off where the session has no workflows: outside a container worker, or a personal session", async () => {
  for (const mode of MODES)
    for (const name of ["SendMessage", "Workflow"])
      expect(await verdict(mode, name, { native: "allow" }, false, { script: "export const meta = {}" })).toEqual(deny(OUTSIDE_TOOL));
});

test("in a container worker, a message to a helper goes as any call, and a workflow runs from its script alone, then asks in every mode but where a rule says", async () => {
  const ctx = (mode: (typeof MODES)[number], facts: Facts = {}) => ({ ...context(mode, facts), workerTools: true });
  const script = { script: "export const meta = { name: 'w', description: 'd' }" };
  const ASK: ToolVerdict = { decision: "ask", reason: "Dispand asks the owner about every workflow, showing its script.", question: "tool" };
  for (const mode of MODES) {
    expect(await toolVerdict(ctx(mode, { native: "allow" }), "SendMessage", { to: "t1" }, "/work")).toEqual(ALLOW);
    for (const input of [
      {},
      { script: "" },
      { ...script, scriptPath: "/x.js" },
      { ...script, name: "review" },
      { ...script, resumeFromRunId: "wf_1" },
      { name: "review" },
    ])
      expect(await toolVerdict(ctx(mode, { native: "allow" }), "Workflow", input, "/work")).toEqual(deny(WORKFLOW_SCRIPT_ONLY));
    expect(await toolVerdict(ctx(mode), "Workflow", { ...script, args: { q: 1 }, description: "x", title: "y" }, "/work")).toEqual(ASK);
    expect(await toolVerdict(ctx(mode, { native: "allow" }), "Workflow", script, "/work")).toEqual(ALLOW);
    expect(await toolVerdict(ctx(mode, { native: "deny" }), "Workflow", script, "/work")).toEqual(deny(NATIVE_DENIAL));
  }
});

test("a steered session's edit inside the boundary asks the owner, whatever else would allow it; its reads stay free", async () => {
  const ask = { decision: "ask", reason: "Dispand asks the owner about every file edit in this conversation.", question: "tool" };
  // Default mode is what a steered start runs in (`asRun`).
  expect(await verdict("default", "Write", { edit: "allow" }, true)).toEqual(ask);
  expect(await verdict("default", "Edit", { edit: "allow" }, true)).toEqual(ask);
  expect(await verdict("default", "Read", { read: "allow" }, true)).toEqual(ALLOW);
  expect(await verdict("default", "Write", { edit: "deny" }, true)).toEqual(deny(PROTECTED_DENIAL));
  // Not steered: the CLI's own mode decides, as before.
  expect(await verdict("default", "Write", { edit: "allow" })).toEqual({ decision: "cli", then: "tool" });
});

test("a personal session's WebFetch is refused with where to fetch instead, whatever a rule or bypass says; a workspace session's is not", async () => {
  const facts = { native: "allow" as const, read: "allow" as const };
  for (const mode of MODES) {
    const personal = await toolVerdict(
      { ...context(mode, facts), start: { permissionMode: mode, grant: { id: "grant-1", enrollmentId: "enrollment-1", ttlMs: 60_000 } } },
      "WebFetch",
      { url: "https://example.com" },
      "/work",
    );
    expect(personal).toEqual(deny(PERSONAL_WEB_FETCH));
    expect(await verdict(mode, "WebFetch", facts, false, { url: "https://example.com" })).not.toEqual(deny(PERSONAL_WEB_FETCH));
  }
});

test("a steered session on a personal subscription, as a trial on its presser's, runs the strictest way: edits, commands and MCP calls ask, WebFetch is refused", async () => {
  const start = asRun({
    sessionId: "ses_1",
    harness: "claude-code",
    cwd: { mode: "per-run", runKey: "run_1" },
    systemPrompt: "",
    prompt: "Go",
    expectedOutputs: [],
    interactive: false,
    permissionMode: "bypassPermissions",
    skills: [],
    mcpServers: [{ name: "mail", type: "runner", tool: "gmail", unasked: ["send"], denied: [] }],
    jobToken: "tok",
    unasked: ["rows_list"],
    rules: { allow: ["Bash", "Edit"], deny: [] },
    nativePlugins: [{ pluginId: "plg_1", digest: `sha256:${"a".repeat(64)}`, managedServers: [] }],
    grant: { id: "grant-1", enrollmentId: "enrollment-1", ttlMs: 60_000 },
    steered: true,
  });
  // Its subscription takes nothing away from the steered start: bypass, saved allowances, unasked actions and native plugins are gone.
  expect(start).toMatchObject({ permissionMode: "default", rules: { allow: [], deny: [] }, mcpServers: [{ unasked: [] }] });
  expect(start).not.toHaveProperty("unasked");
  expect(start).not.toHaveProperty("nativePlugins");
  const as = (name: string, facts: Facts, input: Record<string, unknown> = {}) =>
    toolVerdict({ ...context(start.permissionMode, facts, true), start }, name, input, "/work");
  expect(await as("Edit", { edit: "allow" })).toEqual({
    decision: "ask",
    reason: "Dispand asks the owner about every file edit in this conversation.",
    question: "tool",
  });
  expect(await as("Bash", {}, { command: "curl https://example.com" })).toEqual({ decision: "ask", reason: SHELL_ASK, question: "tool" });
  expect(await as("mcp__mail__send", { policy: "ask" })).toEqual({ decision: "ask", reason: MCP_ASK, question: "mcp" });
  expect(await as("WebFetch", { native: "allow", read: "allow" }, { url: "https://example.com" })).toEqual(deny(PERSONAL_WEB_FETCH));
});
