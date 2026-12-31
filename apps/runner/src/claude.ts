import { managedLoaded, managedLoadedError, type ManagedNative } from "./sandbox/native-plugins.ts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { basename, join } from "node:path";
import {
  AbortError,
  type CanUseTool,
  type HookCallback,
  createSdkMcpServer,
  type McpServerConfig,
  type Options,
  type PermissionResult,
  type PreToolUseHookInput,
  query,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKUserMessage,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ASK,
  askDescription,
  mcpActionName,
  type ClaudeSessionStart,
  type HarnessEvent,
  MAX_ANSWERED,
  offersAsk,
  type QuestionPayload,
  REQUEST_APPROVAL,
  REQUEST_APPROVAL_ARGUMENTS,
  REQUEST_APPROVAL_DESCRIPTION,
  TOOL_TEXTS,
  toolArgs,
  type PlanLimits,
  type UsageLogin,
} from "@dispand/runner-protocol";
import {
  ambiguousServer,
  ambiguousServerError,
  CONNECTOR_PLUGIN,
  CONNECTOR_SERVER,
  connectorLoadedError,
  isConnectorName,
  reservedTaken,
  reservedTakenError,
} from "./mcp.ts";
import { readFileSync } from "node:fs";
import { toolPolicy } from "./tool-policy.ts";
import { z } from "zod";
import { codexDenied, type PermissionBoundary, permissionBoundary, PROTECTED_DENIAL, READ_ASK, READ_DENIAL, TOOL_SHAPES } from "./boundary.ts";
import {
  askChoices,
  MAX_WAITING_BYTES,
  waitingSize,
  BypassRefused,
  askTool,
  type ChoiceQuestion,
  type HarnessSession,
  ownerQuestions,
  requestApproval,
  sessionOutcome,
  type TurnEnd,
} from "./outcome.ts";
import { fitsWhole } from "./sanitize.ts";
import { PLANS_DIR } from "./workdir.ts";
import { type Launch, spawnIn } from "./sandbox/worker.ts";
import type { SessionTools } from "./sandbox/tools.ts";
import { nativePermissions, nativeRuleForCall } from "./native-permissions.ts";
import { failure } from "./failure.ts";
import { claudeUsage, type usageStore } from "./usage.ts";
import { claudeHelpers } from "./helpers.ts";
import { claudeEventLimits, claudePlanLimits } from "./plan-limits.ts";

export { BypassRefused };
export type ClaudeSession = HarnessSession;

export type ClaudeDeps = {
  query?: typeof query;
  /** Dispand's input number of the start (protocol 43), whose prompt is the session's first message. */
  startInput?: number;
  /** Where the CLI runs: a worker's launch (`sandbox/worker.ts`), else the SDK spawns it here. */
  launch?: Launch;
  /** A sandboxed session's tools, connected by the supervisor: offered in-process, each call decided by the relay. */
  sessionTools?: SessionTools;
  /** The CLI's environment, from `claudeEnv`: the boundary reads `CLAUDE_CONFIG_DIR` from it too. */
  env?: NodeJS.ProcessEnv;
  /** This runner's own Dispand (its config's `server`): its connector is left out of the session (`connectorOff`). */
  dispand?: string;
  /** From the machine's config: whether `bypassPermissions` may be used. */
  allowBypass?: boolean;
  /** The signed-in `claude` binary to run. */
  claudePath?: string;
  /** This session's skill packages, written as plugins (`skills.ts` `writeSkills`): loaded, readable, never editable. */
  pluginRoots?: string[];
  /**
   * The container image: the conversation's native plugins, at their read-only mounts in the
   * worker, loaded whole (commands, agents, skills, hooks, MCP servers but the managed ones).
   */
  nativePlugins?: string[];
  /** Each native plugin's names and the servers Dispand manages for it: checked against what Claude Code loaded (`managedLoaded`). */
  nativeManaged?: ManagedNative[];
  /** Where each plugin server of the session starts, by its name: paths in its arguments are read from there. */
  serverDirs?: Record<string, string>;
  /** Whether the session's tool grants are current, read at each call (`ToolPolicyOptions.current`). */
  permissionsCurrent?: () => boolean;
  /** The session's MCP servers (`mcp.ts` `mcpConfigFor`): each must connect before the first turn. */
  mcpServers?: Record<string, McpServerConfig>;
  /** The name of Dispand's Job server among them, when the session has one: its tools run without a question. */
  jobServer?: string;
  /** With `jobServer`: the tools of the Job's tools server that run without a question, by their name there. */
  unasked?: string[];
  secrets?: string[];
  /**
   * A personal session's only model route: its grant's relay and the grant's token, which the CLI
   * sends as its OAuth bearer. The relay swaps the subscription's token in (`claude-personal.ts`).
   */
  subscriptionRelay?: { url: string; grant: string };
  /** Where what each CLI session reported is kept: a resume subtracts it from the CLI's totals, which hold it again. */
  usage?: Pick<ReturnType<typeof usageStore>, "load" | "save">;
  /** Takes the CLI's plan limits after each turn (`plan-limits.ts`), null on a key login; a personal session's, its subscription's. */
  planLimits?: (limits: PlanLimits | null) => void;
};

/** The variables that would give the CLI a credential or another model route: a personal worker gets none of them. */
const MODEL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_CUSTOM_HEADERS",
];

/** A personal worker's environment: the relay as its base URL, and the grant's token in the OAuth variable (any value there makes the CLI send subscription-mode requests). */
export function personalClaudeEnv(env: NodeJS.ProcessEnv, relay: { url: string; grant: string }): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of MODEL_ENV) delete out[key];
  return { ...out, ANTHROPIC_BASE_URL: relay.url, CLAUDE_CODE_OAUTH_TOKEN: relay.grant };
}

/**
 * Why one of the session's own plugins (`roots`) didn't load, from the init message's
 * `plugin_errors`, or null. An error is ours when it names one of the roots' paths or
 * `<name>@inline`. A duplicate-name error, which the machine's own plugin of the same name could
 * cause, isn't a failure: the skills still load (recorded on Claude Code 2.1.316, which reports
 * none at all: `fixtures/init-duplicate-plugin.json`).
 */
export function pluginFailure(
  errors: { plugin: string; type: string; message: string; path?: string }[] | undefined,
  roots: string[],
  kind = "skill package",
): string | null {
  for (const error of errors ?? []) {
    const root = roots.find((r) => error.path === r || error.plugin === `${basename(r)}@inline`);
    if (!root || /duplicate/i.test(error.type)) continue;
    return `${kind} ${basename(root)} didn't load: ${error.message}`;
  }
  return null;
}

const SUBMIT_OUTPUTS = "mcp__dispand__submit_outputs";
/**
 * The CLI's own tools a session may have: those that stay inside it. Any other is off, one a later
 * version adds included: the CLI also offers the machine user's other sessions, cloud and scheduled
 * agents and publishing. `SendMessage` and `Workflow` come only in a container worker (`WORKER_TOOLS`).
 */
export const CLI_TOOLS = [
  "Agent",
  "AskUserQuestion",
  "Bash",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "ListMcpResourcesTool",
  "LSP",
  "McpTaskCheck",
  "Monitor",
  "NotebookEdit",
  "PowerShell",
  "Read",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "ReportFindings",
  "Skill",
  "SubagentHandback",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers",
  "WebFetch",
  "WebSearch",
  "Write",
];
/**
 * The CLI's tools a session has only in a container worker, never a personal one's: there `SendMessage` reaches only the
 * session's own helpers (the worker holds no other session), and a workflow's agents reach nothing the worker doesn't.
 */
const WORKER_TOOLS = new Set(["SendMessage", "Workflow"]);
/** Whether a session gets `WORKER_TOOLS`. */
export const workerToolsOn = (start: Pick<ClaudeSessionStart, "restricted" | "grant">, deps: Pick<ClaudeDeps, "launch">) =>
  deps.launch !== undefined && start.restricted !== true && start.grant === undefined;
/** What a `Workflow` call may hold: a script, its arguments, and the two fields the CLI ignores. */
const WORKFLOW_INPUT = new Set(["script", "args", "description", "title"]);
export const WORKFLOW_SCRIPT_ONLY =
  "A workflow runs from the script given in this call (`script`) only: `scriptPath`, `name` and `resumeFromRunId` are off here.";
const WORKFLOW_ASK = "Dispand asks the owner about every workflow, showing its script.";
/** `Task`: what older versions call `Agent`. */
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const KNOWN_TOOLS = new Set([...CLI_TOOLS, ...SUBAGENT_TOOLS, ...Object.keys(TOOL_SHAPES)]);
const OUTSIDE_TOOL = "This tool reaches outside the session, or isn't one Dispand knows: it is off here.";
/** A personal session's worker reaches only its model's relay: the CLI's own fetch would fail with a bare network error. */
export const PERSONAL_WEB_FETCH =
  "WebFetch can't reach the internet in this session: it runs in the session's own sandbox, which reaches only the model. Fetch the page with curl in a command instead (that works when the runner sets personalInternet), or with a web tool this agent has, such as Exa or Browser.";
const OUTSIDE_AGENT = "A subagent runs inside this session: leave isolation out, or use worktree.";
/** Tools that run commands (Monitor runs one and streams it; PowerShell is the Windows shell). */
const SHELL_TOOLS = new Set(["Bash", "Monitor", "PowerShell"]);
const SHELL_ASK = "Dispand asks the owner about every shell command.";
const REQUEST_APPROVAL_TOOL = `mcp__dispand__${REQUEST_APPROVAL}`;
/** The longest tool-call timeout Claude Code takes (its cap, the largest `setTimeout` delay). */
export const DISPAND_TOOL_TIMEOUT_MS = 2_147_483_647;
const ASK_TOOL = `mcp__dispand__${ASK}`;
const MCP_ASK = "Dispand asks the owner about every MCP tool call.";
const STEERED_EDIT_ASK = "Dispand asks the owner about every file edit in this conversation.";
/** An MCP server's tool, Dispand's own (`submit_outputs`, `request_approval`, `ask`) aside: each call asks the owner. */
const isMcpTool = (name: string) => name.startsWith("mcp__") && name !== SUBMIT_OUTPUTS && name !== REQUEST_APPROVAL_TOOL && name !== ASK_TOOL;

const nativeCall = (tool: string, input: Record<string, unknown>) => ({
  cli: "claude-code" as const,
  tool,
  ...(typeof input.command === "string" ? { command: input.command } : {}),
  ...(typeof input.url === "string" ? { url: input.url } : {}),
});

/** What a session's parts change as its turns go: one record, so each part reads the current value. */
export type ClaudeState = {
  /** Set once the session has its outcome (result or error): nothing runs or is emitted after it. */
  finished: boolean;
  reportedTurnId: string | undefined;
  /** Set by `interrupt()` during a turn: the turn it cuts short ends with an error result. */
  interrupted: boolean;
  /** Aborted by `interrupt()`: withdraws the outputs confirmation the cut turn was waiting for. */
  turnAbort: AbortController;
  /** Set by `hold()`: every turn is cut, no message goes to the CLI again, and a stop ends the session quietly. */
  held: boolean;
  /** The CLI's live background tasks (agents, teammates, workflows, shells), by task id: one may outlive its turn. */
  tasks: Set<string>;
  /** When its last background task ended, unheld: the CLI starts the turn that reads that task's result right after (`working`). */
  tasksEndedAt: number | undefined;
  /** Of `tasks`, the helpers and workflows: an unattended session waits for them, not for a shell left running. */
  awaited: Set<string>;
  /** Bumped as the last awaited task ends: a wake timer from an earlier one is stale. */
  drains: number;
  /** A non-interactive turn's end while awaited tasks ran: the end of the turn reading their results decides instead. */
  deferredEnd: TurnEnd | undefined;
  /** The CLI runs a turn of its own (its `init` or `running`, until its result), not only a helper's question. */
  cliTurn: boolean;
  /**
   * A question was asked while a steer was on its way: the cut turn can't pass for the one that
   * goes on, or the engine would keep that question open. It ends, and the steer is the next turn.
   */
  askedWhileSteering: boolean;
  /**
   * The approval the turn waits on, from the moment the CLI is about to call `request_approval`:
   * a model may send other calls in the same turn, and those that run unasked (Dispand's own
   * tools) would act before the owner answered. They wait for the answer, and aren't run after
   * a "no". Settled by the tool; a turn that ends first settles it as not approved.
   */
  approval: { answered: Promise<boolean>; settle: (approved: boolean) => void } | null;
};

/**
 * Prepares a session before anything runs: whether it may run at all, the CLI's environment, the
 * files it loads, reads and edits, and the policy its tool calls go through.
 */
function prepareSandbox(start: ClaudeSessionStart, cwd: string, deps: ClaudeDeps) {
  if (start.permissionMode === "bypassPermissions" && !deps.allowBypass) {
    throw new BypassRefused();
  }
  // A personal session runs only in a worker whose one model route is its grant's relay: never on the machine's own Claude login.
  if (start.grant && (!deps.subscriptionRelay || !deps.launch)) throw new Error("a personal session needs its worker and its relay");
  if (start.grant) deps = { ...deps, env: personalClaudeEnv(deps.env ?? process.env, deps.subscriptionRelay!) };
  // A restricted session loads no skill package, whatever it was given.
  const pluginRoots = start.restricted ? [] : (deps.pluginRoots ?? []);
  const nativePlugins = start.restricted ? [] : (deps.nativePlugins ?? []);
  const boundary = permissionBoundary(cwd, homedir(), deps.env ?? process.env, [...pluginRoots, ...nativePlugins]);
  /**
   * A tool of Dispand's Job server (Dispand authorizes each of its calls itself), or an action
   * of the agent's tools that it lets run unasked: the owner isn't asked.
   */
  const tools = toolPolicy(start, {
    harness: "claude-code",
    ...(deps.jobServer === undefined ? {} : { jobServer: deps.jobServer, unasked: deps.unasked ?? [] }),
    bypass: start.permissionMode === "bypassPermissions",
    forbidden: codexDenied([...(deps.secrets ?? []), join(cwd, ".claude"), join(cwd, ".codex"), join(cwd, ".mcp.json"), ...pluginRoots]),
    ...(deps.serverDirs ? { serverDirs: deps.serverDirs } : {}),
    ...(deps.permissionsCurrent ? { current: deps.permissionsCurrent } : {}),
  });
  const native = nativePermissions("claude-code", start.jobToken ? start.rules : undefined);
  return { deps, pluginRoots, nativePlugins, boundary, tools, native };
}

/**
 * The user messages fed to the CLI: a queue the SDK reads until it is closed, from once `gate`
 * settles (the session's MCP servers are set up).
 */
function inputQueue(verbatim: (text: string) => Promise<boolean>, gate: Promise<void>) {
  const messages: SDKUserMessage[] = [];
  /** The messages the CLI read, by uuid. */
  const taken = new Set<string>();
  let wake: (() => void) | undefined;
  let closed = false;
  let held = false;
  async function* read(): AsyncGenerator<SDKUserMessage> {
    await gate;
    for (;;) {
      if (messages.length > 0 && !held) {
        const next = messages.shift()!;
        // A slash command Dispand may not run goes as written; everything else as usual, so the
        // turn keeps the CLI's turn-start context (skill listings, CLAUDE.md), which client_composed drops.
        const composed = await verbatim(typeof next.message.content === "string" ? next.message.content : "");
        // Held while it was checked: it stays here, and never reaches the CLI.
        if (held) {
          messages.unshift(next);
          continue;
        }
        taken.add(next.uuid!);
        yield composed ? { ...next, client_composed: true } : next;
      } else if (closed) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  return {
    iterable: read(),
    /** Queues a message (`now`: the CLI cuts its running turn and takes it at once); returns its uuid, or null once closed. */
    push(text: string, priority?: "now"): string | null {
      if (closed) return null;
      const uuid = randomUUID();
      messages.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid, ...(priority ? { priority } : {}) });
      notify();
      return uuid;
    },
    isClosed: () => closed,
    /** Whether the CLI read the message `uuid`. */
    taken: (uuid: string) => taken.has(uuid),
    /** Held: the messages the CLI didn't read stay here, and start no turn. */
    hold: () => {
      held = true;
    },
    /** Ends the input: messages still queued are dropped, so no further turn starts. */
    close: () => {
      closed = true;
      messages.length = 0;
      notify();
    },
  };
}

/**
 * Everything that enters the CLI as a user message, in one place: which messages go as written,
 * the queue the CLI reads, the messages not yet answered (and the limits on them), and steers.
 */
function claudeInput(ctx: { queryReady: Promise<ReturnType<typeof query>>; gate: Promise<void>; finish: (event: HarnessEvent) => void }) {
  const { queryReady, finish } = ctx;
  let commands: Promise<Set<string>> | undefined;
  /**
   * Whether `text` must go as written: it starts (after any whitespace) with `/` and isn't a
   * command the CLI may run for Dispand, a skill or a plugin/custom command, never a built-in.
   */
  async function verbatim(text: string): Promise<boolean> {
    // An @ mention makes the CLI read a file before any tool check runs: never expanded.
    if (text.includes("@")) return true;
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("/")) return false;
    const name = /^\/([^\s/]+)/.exec(trimmed)?.[1];
    if (!name) return true;
    commands ??= queryReady
      .then((q) => q.supportedCommands())
      .then(
        (list) => {
          // CLIs that flag built-ins: everything else is a skill or a plugin/custom command, minus
          // every spelling a built-in owns (a custom `config` or an alias of it stays a built-in's).
          // Others: plugin (namespaced) names only.
          const spellings = (c: (typeof list)[number]) => [c.name, ...(c.aliases ?? [])];
          const flagged = list.some((c) => c.builtin !== undefined);
          const builtin = new Set(list.filter((c) => c.builtin === true).flatMap(spellings));
          const allowed = flagged ? list.filter((c) => c.builtin !== true).flatMap(spellings) : list.flatMap(spellings).filter((name) => name.includes(":"));
          return new Set(allowed.filter((name) => !builtin.has(name)));
        },
        () => new Set<string>(),
      );
    return !(await commands).has(name);
  }
  const input = inputQueue(verbatim, ctx.gate);
  /** Messages sent and not yet answered by a result: a turn runs while there is one. */
  const unanswered: string[] = [];
  const unansweredBytes = new Map<string, number>();

  /**
   * Steers sent with priority `now`, by uuid, until the CLI shows which turn took them. Such a
   * message cuts the CLI's running turn (its tools are stopped) and starts the next one at once:
   * Dispand reports both as the one turn the steer joined.
   */
  const steers = new Map<string, (outcome: "steered" | "queued") => void>();

  /** Dispand's input number of each message it numbered (protocol 62), by uuid, until a result answers it. */
  const numbers = new Map<string, number>();

  /** Every user message starts (or joins) a turn; `n`: Dispand's number for it, if it has one. */
  function say(text: string, priority?: "now", n?: number): string | null {
    const uuid = input.push(text, priority);
    if (uuid) {
      unanswered.push(uuid);
      unansweredBytes.set(uuid, waitingSize(text));
      if (n !== undefined) numbers.set(uuid, n);
    }
    return uuid;
  }

  /** Whether the session may take `text` on top of what waits: past its bytes, it ends. */
  function admit(text: string): boolean {
    const waiting = [...unansweredBytes.values()].reduce((a, b) => a + b, 0);
    if (waiting + waitingSize(text) <= MAX_WAITING_BYTES) return true;
    // Every error is terminal for the engine, so the session ends with it.
    finish({ type: "error", message: "too much text waiting for the agent: the session was stopped" });
    return false;
  }

  /** Settles the steers the CLI took (`uuids`): each joined the turn, as long as it hasn't ended. */
  function steersTaken(uuids: string[]) {
    for (const uuid of uuids) {
      steers.get(uuid)?.("steered");
      steers.delete(uuid);
    }
  }

  /**
   * A result answers the messages it lists (several may have run as one turn), or else the oldest.
   * Returns Dispand's numbers of those it answered: they are in the CLI's transcript now.
   */
  function answered(msg: Extract<SDKMessage, { type: "result" }>): number[] {
    const uuids = msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : []);
    const done: number[] = [];
    const drop = (n: number) => {
      for (const uuid of unanswered.splice(0, n)) {
        unansweredBytes.delete(uuid);
        const number = numbers.get(uuid);
        if (number !== undefined) done.push(number);
        numbers.delete(uuid);
      }
    };
    if (uuids.length === 0) drop(1);
    for (const uuid of uuids) {
      const i = unanswered.indexOf(uuid);
      // Messages before it were folded into this turn or an earlier one.
      if (i >= 0) drop(i + 1);
    }
    return done;
  }

  return {
    iterable: input.iterable,
    isClosed: input.isClosed,
    close: input.close,
    say,
    steersTaken,
    answered,
    /** Messages sent and not yet answered by a result. */
    waiting: () => unanswered.length,
    /** Of those, the ones the CLI read: each still runs a turn. */
    inCli: () => unanswered.filter(input.taken).length,
    hold: input.hold,
    /** Whether a steer is on its way. */
    steering: () => steers.size > 0,
    /** The turn ended without the steers on their way: each is the next message. */
    steersQueued() {
      for (const settle of steers.values()) settle("queued");
      steers.clear();
    },
    /** The session ended: messages still queued are dropped, so no further turn starts. */
    drop() {
      input.close();
      unanswered.length = 0;
      unansweredBytes.clear();
      numbers.clear();
    },
    send: (text: string, n?: number) => {
      if (admit(text)) say(text, undefined, n);
    },
    /** A steer joins the turn running now (`running`: the one the steer targets) only as its only message. */
    steer(text: string, running: () => boolean, n?: number): Promise<"steered" | "queued"> {
      if (!admit(text)) return Promise.resolve("queued");
      // Only into the turn running now, as its only message: `now` cuts whatever turn the CLI
      // runs, so with another message waiting it could cut that one's. Otherwise an ordinary message.
      if (!running() || unanswered.length !== 1) {
        say(text, undefined, n);
        return Promise.resolve("queued");
      }
      return new Promise((settle) => {
        const uuid = say(text, "now", n);
        if (uuid) steers.set(uuid, settle);
        else settle("queued");
      });
    },
  };
}

/** Dispand's own tools, in the in-process `dispand` server, and the approval the turn waits on. */
function dispandTools(ctx: {
  start: ClaudeSessionStart;
  state: ClaudeState;
  outcome: ReturnType<typeof sessionOutcome>;
  ask: ReturnType<typeof ownerQuestions>["ask"];
}) {
  const { start, state, outcome, ask } = ctx;
  const submitOutputs = tool(
    "submit_outputs",
    TOOL_TEXTS.submitOutputsDescription,
    Object.fromEntries(start.expectedOutputs.map((f) => [f.name, z.string().describe(f.description ?? f.name)])),
    async (args, extra) => {
      // Withdrawn when the call is cancelled or its turn interrupted: a late answer finds nothing to resolve.
      const callSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      const signal = callSignal ? AbortSignal.any([callSignal, state.turnAbort.signal]) : state.turnAbort.signal;
      return { content: [{ type: "text", text: await outcome.submit(args, signal) }] };
    },
  );

  const expectApproval = () => {
    if (state.approval) return;
    let settle!: (approved: boolean) => void;
    const mine = { answered: new Promise<boolean>((resolve) => (settle = resolve)), settle };
    state.approval = mine;
    // A turn that ends before the tool answered (the call never ran, or was cut): its other
    // calls aren't run, and the next turn starts with nothing pending.
    state.turnAbort.signal.addEventListener(
      "abort",
      () => {
        settle(false);
        if (state.approval === mine) state.approval = null;
      },
      { once: true },
    );
  };
  /** False when the turn's approval request was denied (true when there is none, or it was approved). */
  const turnApproved = () => state.approval?.answered ?? Promise.resolve(true);

  const requestApprovalTool = tool(
    REQUEST_APPROVAL,
    REQUEST_APPROVAL_DESCRIPTION,
    // Anything is let through to the tool, which says in words what is wrong with it: a call the
    // CLI rejected before it ran would leave the turn's other calls waiting for an answer that never comes.
    {
      message: z.unknown().describe(`${REQUEST_APPROVAL_ARGUMENTS.message} (text)`),
      proposal: z.unknown().optional().describe(REQUEST_APPROVAL_ARGUMENTS.proposal),
    },
    async (args, extra) => {
      const callSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      const signal = callSignal ? AbortSignal.any([callSignal, state.turnAbort.signal]) : state.turnAbort.signal;
      expectApproval();
      const waiting = state.approval;
      const outcome = await requestApproval(ask, args, signal);
      waiting?.settle(outcome.approved);
      if (state.approval === waiting) state.approval = null;
      return { content: [{ type: "text", text: outcome.text }] };
    },
  );

  /** Only when the start offers it (`offersAsk`): Dispand answers it (an agent's Job, or a person), so the owner isn't asked about calling it. */
  const asks = offersAsk(start);
  const askingTool = tool(
    ASK,
    // It can start helpers: told when an agent is the one to ask instead.
    askDescription(start, true),
    // As for `request_approval`: anything is let through, and the tool says what is wrong with it.
    {
      to: z.unknown().optional().describe("The id of whom you ask, as listed; leave it out when nobody listed fits"),
      questions: z
        .unknown()
        .describe("Your questions: [{ question, header?, options?: [{ label, description? }], multiSelect? }], each with all it needs to be answered"),
    },
    async (args, extra) => {
      const callSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      const signal = callSignal ? AbortSignal.any([callSignal, state.turnAbort.signal]) : state.turnAbort.signal;
      const outcome = await askTool(ask, args, start, signal);
      return { content: [{ type: "text", text: outcome.text }], ...(outcome.ok ? {} : { isError: true }) };
    },
  );
  return { submitOutputs, expectApproval, turnApproved, requestApprovalTool, asks, askingTool };
}

/** What the CLI's two permission phases decide with: `canUseTool` and the PreToolUse hook. */
type PermissionContext = {
  start: Pick<ClaudeSessionStart, "permissionMode" | "jobToken" | "steered" | "grant">;
  tools: Pick<ReturnType<typeof toolPolicy>, "check" | "decide">;
  boundary: Pick<PermissionBoundary, "editDecision" | "readDecision" | "sessionUpdates">;
  native: Pick<ReturnType<typeof nativePermissions>, "decision" | "remember">;
  ask: ReturnType<typeof ownerQuestions>["ask"];
  asks: boolean;
  expectApproval: () => void;
  turnApproved: () => Promise<boolean>;
  isRelayed: (name: string) => boolean;
  /** Whether the session has `WORKER_TOOLS` (`workerToolsOn`). */
  workerTools?: boolean;
};

/**
 * How `canUseTool` decides a call the owner is asked about: `tool`, the permission question (a
 * native rule offered to remember); `unsure`, the same with none (the runner can't tell which
 * files it would touch); `mcp`, the tool policy's own question, one call at a time; `choices`,
 * `AskUserQuestion`'s questions.
 */
export type OwnerQuestion = "tool" | "unsure" | "mcp" | "choices";

/** A call's verdict, in the order both phases follow (`toolVerdict`). */
export type ToolVerdict =
  | { decision: "deny"; reason: string }
  | { decision: "allow" }
  /** The owner decides: the hook makes the CLI ask (`reason`), and `canUseTool` asks them so. */
  | { decision: "ask"; reason: string; question: OwnerQuestion }
  /** The CLI's own mode and rules decide; if it asks anyway, `canUseTool` answers so. */
  | { decision: "cli"; then: OwnerQuestion | "allow" };

const NATIVE_DENIAL = "This native CLI rule is denied for this session.";

/**
 * The one ordered verdict on a tool call, for both of the CLI's permission phases: the PreToolUse
 * hook, before the CLI's own rules (`current`: the CLI's directory), and `canUseTool`, when the
 * CLI asks (`current` null: relative paths are then the owner's call). First match wins:
 *
 * 1. a turn whose approval request was denied runs nothing else;
 * 2. the tool policy's refusals (a disabled action, a protected argument);
 * 3. Dispand's own tools (`request_approval` asks the owner itself, in the agent's words);
 * 4. a relayed tool, which the relay decides at the call;
 * 5. any other MCP call, one owner question at a time, whatever a rule says;
 * 5b. a tool of the CLI's that isn't in `CLI_TOOLS` (nor `WORKER_TOOLS` where they're on), and a subagent started outside the
 *     session: refused; so is a personal session's `WebFetch`, with where to fetch instead, and a workflow from anything but its script;
 * 6. the file boundary's refusals and allowed reads;
 * 7. a native rule's denial;
 * 8. a path the boundary can't decide on: the owner, never a rule or bypass;
 * 9. `AskUserQuestion`, the owner's choices;
 * 10. a native rule's allowance;
 * 10a. every other workflow, outside bypass too;
 * 10b. a steered session's edits inside the boundary (its own CLI rules can't allow one);
 * 11. every shell command, outside bypass (the CLI would auto-approve some);
 * 12. bypass, then the CLI's own mode and rules.
 */
export async function toolVerdict(ctx: PermissionContext, name: string, input: Record<string, unknown>, current: string | null): Promise<ToolVerdict> {
  const { start, tools, boundary, native, asks, turnApproved, isRelayed } = ctx;
  if (name !== REQUEST_APPROVAL_TOOL && !(await turnApproved())) return { decision: "deny", reason: TOOL_TEXTS.notRunAfterDenial };
  // Read after the wait: a narrowing that came meanwhile counts.
  const policy = tools.check({ name, input });
  if (typeof policy === "object") return { decision: "deny", reason: policy.deny };
  if (name === SUBMIT_OUTPUTS || name === REQUEST_APPROVAL_TOOL || (name === ASK_TOOL && asks)) return { decision: "cli", then: "allow" }; // NOSONAR: `then` is a word, not a function
  if (isRelayed(name)) return { decision: "allow" };
  if (isMcpTool(name)) return policy === "ask" ? { decision: "ask", reason: MCP_ASK, question: "mcp" } : { decision: "cli", then: "mcp" }; // NOSONAR: `then` is a word, not a function
  const workerTool = WORKER_TOOLS.has(name) && ctx.workerTools === true;
  if (!name.startsWith("mcp__") && !KNOWN_TOOLS.has(name) && !workerTool) return { decision: "deny", reason: OUTSIDE_TOOL };
  if (SUBAGENT_TOOLS.has(name) && input.isolation !== undefined && input.isolation !== "worktree") return { decision: "deny", reason: OUTSIDE_AGENT };
  if (name === "WebFetch" && start.grant) return { decision: "deny", reason: PERSONAL_WEB_FETCH };
  if (name === "Workflow" && !(typeof input.script === "string" && input.script !== "" && Object.keys(input).every((key) => WORKFLOW_INPUT.has(key))))
    return { decision: "deny", reason: WORKFLOW_SCRIPT_ONLY };
  const edit = boundary.editDecision(name, input, current);
  const read = boundary.readDecision(name, input, current);
  const unsure = edit === "ask" || read === "ask";
  if (!unsure) {
    if (edit === "deny") return { decision: "deny", reason: PROTECTED_DENIAL };
    if (read === "deny") return { decision: "deny", reason: READ_DENIAL };
    // Inside the read allowlist (a skill's own files under plugins/ included): read without a question.
    if (read === "allow") return { decision: "allow" };
  }
  const rule = native.decision(nativeCall(name, input));
  if (rule === "deny") return { decision: "deny", reason: NATIVE_DENIAL };
  if (unsure) return { decision: "ask", reason: READ_ASK, question: "unsure" };
  if (name === "AskUserQuestion") return { decision: "cli", then: "choices" }; // NOSONAR: `then` is a word, not a function
  if (rule === "allow") return { decision: "allow" };
  if (name === "Workflow") return { decision: "ask", reason: WORKFLOW_ASK, question: "tool" };
  // A steered session's edits ask whatever else would allow them (a managed policy the user settings don't hold).
  if (start.steered && edit === "allow") return { decision: "ask", reason: STEERED_EDIT_ASK, question: "tool" };
  const bypass = start.permissionMode === "bypassPermissions";
  if (SHELL_TOOLS.has(name) && !bypass) return { decision: "ask", reason: SHELL_ASK, question: "tool" };
  return { decision: "cli", then: bypass ? "allow" : "tool" }; // NOSONAR: `then` is a word, not a function
}

/** The CLI's question about a tool call it would ask about: `toolVerdict`'s, with the owner asked where it says so. */
function claudeCanUseTool(ctx: PermissionContext): CanUseTool {
  const { start, tools, boundary, native, ask } = ctx;
  const canUseTool: CanUseTool = async (toolName, toolInput, { signal, suggestions }): Promise<PermissionResult> => {
    const verdict = await toolVerdict(ctx, toolName, toolInput, null);
    if (verdict.decision === "deny") return { behavior: "deny", message: verdict.reason };
    const how = verdict.decision === "allow" ? "allow" : verdict.decision === "ask" ? verdict.question : verdict.then;
    if (how === "allow") return { behavior: "allow", updatedInput: toolInput };
    // An MCP call is approved one at a time: no rule may let the next ones through.
    if (how === "mcp") {
      const decision = await tools.decide({ name: toolName, input: toolInput }, ask, signal);
      return decision.allow ? { behavior: "allow", updatedInput: toolInput } : { behavior: "deny", message: decision.message };
    }
    if (how === "choices") {
      const questions = (toolInput.questions ?? []) as ChoiceQuestion[];
      const chosen = await askChoices(ask, questions, signal);
      if (chosen === "indistinct") {
        return { behavior: "deny", message: TOOL_TEXTS.questionsTooLong };
      }
      if (chosen === null) return { behavior: "deny", message: TOOL_TEXTS.notAnswered };
      const answers: Record<string, string> = {};
      questions.forEach((q, i) => {
        const a = chosen[i];
        if (a !== undefined) answers[q.question] = a.join(", ");
      });
      return { behavior: "allow", updatedInput: { ...toolInput, answers } };
    }
    const call = nativeCall(toolName, toolInput);
    // A steered session grants nothing for the rest of the session: Allow always is offered as Allow.
    const updates = start.steered ? [] : boundary.sessionUpdates(suggestions);
    const canAlwaysAllow = updates.length > 0;
    const payload: QuestionPayload = { kind: "permission", toolName, input: toolInput, canAlwaysAllow };
    const suggestionsForCall = updates.flatMap((update) =>
      update.type === "addRules" && update.behavior === "allow"
        ? update.rules.map((rule) => (rule.ruleContent === undefined ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`))
        : [],
    );
    // A path the runner can't decide on is never remembered as a rule.
    const remembers = start.jobToken && !start.steered && how === "tool" ? nativeRuleForCall(call, suggestionsForCall) : null;
    if (remembers) payload.remembers = remembers;
    // The owner approves exactly what they see: an input that can't be shown whole isn't asked about.
    if (!fitsWhole({ type: "question", questionId: "", payload })) {
      return { behavior: "deny", message: TOOL_TEXTS.tooLargeToAsk };
    }
    const answer = await ask(payload, signal);
    if (remembers) native.remember(remembers, call, answer);
    if (answer?.kind !== "permission" || answer.decision === "deny") {
      return { behavior: "deny", message: (answer?.kind === "permission" && answer.message) || TOOL_TEXTS.denied };
    }
    if (answer.decision === "allow-always" && canAlwaysAllow) {
      return { behavior: "allow", updatedInput: toolInput, updatedPermissions: updates };
    }
    return { behavior: "allow", updatedInput: toolInput };
  };
  return canUseTool;
}

/** The PreToolUse hook: `toolVerdict` on each tool call, before it runs, the CLI's directory known. */
function preToolUseHook(ctx: PermissionContext): HookCallback {
  return async (hookInput) => {
    const call = hookInput as PreToolUseHookInput;
    if (call.hook_event_name !== "PreToolUse") return {};
    // The other calls of a turn that asks for an approval wait for its answer.
    if (call.tool_name === REQUEST_APPROVAL_TOOL) ctx.expectApproval();
    // Relative paths are against the CLI's own current directory (after any `cd`).
    const current = typeof call.cwd === "string" ? call.cwd : null;
    const verdict = await toolVerdict(ctx, call.tool_name, (call.tool_input ?? {}) as Record<string, unknown>, current);
    if (verdict.decision === "cli") return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: verdict.decision,
        ...(verdict.decision === "allow" ? {} : { permissionDecisionReason: verdict.reason }),
      },
    };
  };
}

/**
 * What a restricted session's CLI gets in its environment, beyond `tools: []`: the switch that
 * takes away its server-side advisor (a second model call that would get the session's text),
 * which neither `tools` nor `disallowedTools` removes (checked with claude 2.1.311).
 */
const RESTRICTED_ENV = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" };

/**
 * The settings that leave Dispand's connector out of a session: denied by name, by its addresses
 * (Claude Code matches them whatever the host's case, an explicit default port or a trailing slash),
 * and as any plugin of the user's settings brings it; Dispand's own plugin turned off. Plugins are
 * named `<plugin>@<marketplace>` there, so the user's own list names them. Checked with claude 2.1.337.
 */
export function connectorOff(deps: Pick<ClaudeDeps, "env" | "dispand">, strict: boolean) {
  let enabled: string[] = [];
  if (!strict) {
    const env = deps.env ?? process.env;
    try {
      const user = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"), "utf8")) as { enabledPlugins?: unknown };
      if (user.enabledPlugins && typeof user.enabledPlugins === "object") enabled = Object.keys(user.enabledPlugins);
    } catch {
      // No settings, or unreadable ones: the check at use (`taken`) still stops the session.
    }
  }
  const plugins = [...new Set(enabled.map((id) => id.split("@")[0]!))];
  return {
    deniedMcpServers: [
      { serverName: CONNECTOR_SERVER },
      ...plugins.map((plugin) => ({ serverName: `plugin:${plugin}:${CONNECTOR_SERVER}` })),
      ...(deps.dispand ? ["/mcp", "/mcp/chatgpt"].map((path) => ({ serverUrl: new URL(path, deps.dispand).href })) : []),
    ],
    enabledPlugins: Object.fromEntries(enabled.filter((id) => id.split("@")[0] === CONNECTOR_PLUGIN).map((id) => [id, false])),
  };
}

/** The CLI's arguments and environment, as the SDK takes them. Where it runs (`spawnIn`) is added where the SDK is called. */
export function claudeOptions(ctx: {
  start: ClaudeSessionStart;
  cwd: string;
  deps: ClaudeDeps;
  pluginRoots: string[];
  nativePlugins: string[];
  boundary: PermissionBoundary;
  tools: ReturnType<typeof toolPolicy>;
  queryAbort: AbortController;
  sdkServers: Record<string, McpServerConfig>;
  canUseTool: CanUseTool;
  hook: HookCallback;
}): Options {
  const { start, cwd, deps, pluginRoots, nativePlugins, boundary, tools, queryAbort, sdkServers, canUseTool, hook } = ctx;
  const restricted = start.restricted === true;
  const workerTools = workerToolsOn(start, deps);
  // Steered (`asRun`): no user settings either (their hooks, allow rules and plugins), and only the servers given here.
  const strict = restricted || start.steered === true;
  return {
    cwd,
    abortController: queryAbort,
    // The user's own settings only: whatever a run folder holds (its .claude/ settings and
    // hooks, .mcp.json) never loads by itself, on start or resume.
    // Restricted: not even the user's settings (their hooks, their MCP servers), no built-in tool, and only the servers given here.
    settingSources: strict ? [] : ["user"],
    tools: restricted ? [] : workerTools ? [...CLI_TOOLS, ...WORKER_TOOLS] : CLI_TOOLS,
    ...(strict ? { strictMcpConfig: true } : {}),
    systemPrompt: { type: "preset", preset: "claude_code", append: start.systemPrompt },
    ...(start.resumeCliSessionId ? { resume: start.resumeCliSessionId } : {}),
    ...(start.model ? { model: start.model } : {}),
    ...(start.effort ? { effort: start.effort } : {}),
    // Native bypass skips managed MCP checks too: implement command/file bypass in the broker.
    permissionMode: start.permissionMode === "bypassPermissions" ? "default" : start.permissionMode,
    includePartialMessages: true,
    // Subagents' text, for their helpers' page (`helpers.ts`).
    forwardSubagentText: true,
    mcpServers: sdkServers,
    // Skill packages only: the runner wrote nothing but plugin.json and skills/ there.
    // Native plugins whole, their MCP servers included (the managed ones are already left out of them).
    ...(pluginRoots.length + nativePlugins.length > 0
      ? {
          plugins: [
            ...pluginRoots.map((path) => ({ type: "local" as const, path, skipMcpDiscovery: true })),
            ...nativePlugins.map((path) => ({ type: "local" as const, path })),
          ],
        }
      : {}),
    canUseTool,
    disallowedTools: tools.disabled(),
    // The highest-priority settings layer the user controls; disallowed edits are also refused in canUseTool.
    // Plans default to ~/.claude/plans, which the boundary denies: keep them in the run folder.
    // No skill or command runs shell commands as it loads (`!` substitutions): the owner approves every command.
    // Nor does the machine user's account come in: its claude.ai connectors, Remote Control, and its other sessions' messages and memory.
    // Nor Dispand's own connector, which would act with a person's grant (`connectorOff`).
    settings: {
      ...boundary.settings(false),
      ...connectorOff(deps, strict),
      plansDirectory: PLANS_DIR,
      disableSkillShellExecution: true,
      disableClaudeAiConnectors: true,
      disableRemoteControl: true,
      crossSessionInbound: "refuse",
      autoMemoryEnabled: false,
    },
    // Nor the user's signed-in browser (Claude in Chrome), which no setting turns off.
    extraArgs: { "no-chrome": null },
    // The boundary's authority: runs before every tool call, auto-approved ones (acceptEdits, rules) included.
    hooks: {
      PreToolUse: [
        {
          hooks: [hook],
        },
      ],
    },
    ...(deps.claudePath ? { pathToClaudeCodeExecutable: deps.claudePath } : {}),
    // Restricted: the CLI's own environment, with its advisor switched off (`env` replaces the whole environment).
    // A container worker's workflows: how many agents at once lifts the CLI's default; the Job's spending, time and container size bound it.
    ...(restricted
      ? { env: { ...(deps.env ?? process.env), ...RESTRICTED_ENV } }
      : workerTools
        ? { env: { ...(deps.env ?? process.env), CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "100" } }
        : deps.env
          ? { env: deps.env }
          : {}),
  };
}

/** What stops a session at the check at use: a reserved name some other server took, or a name that reads as another's. */
function takenCheck(ctx: { deps: ClaudeDeps; sdkServers: Record<string, McpServerConfig> }) {
  const { deps, sdkServers } = ctx;
  const ours = () => [...Object.keys(deps.mcpServers ?? {}), ...Object.keys(sdkServers)];
  const taken = (loaded: { name: string }[]) => {
    const reserved = reservedTaken(
      loaded.map((s) => s.name),
      ours(),
    );
    if (reserved) return reservedTakenError(reserved);
    // What `connectorOff` couldn't name: a plugin's connector the user's settings don't enable.
    const connector = loaded.find((s) => isConnectorName(s.name) && !ours().includes(s.name));
    if (connector) return connectorLoadedError(connector.name);
    const ambiguous = ambiguousServer(
      loaded.map((s) => s.name),
      ours(),
    );
    return ambiguous ? ambiguousServerError(ambiguous) : undefined;
  };
  return taken;
}

/**
 * Connects the session's MCP servers before the first turn, and opens the input (`openGate`) once
 * they are set and, with native plugins, the servers Claude Code loaded are checked.
 */
function connectServers(ctx: {
  q: ReturnType<typeof query>;
  start: ClaudeSessionStart;
  deps: ClaudeDeps;
  nativePlugins: string[];
  sdkServers: Record<string, McpServerConfig>;
  taken: (loaded: { name: string }[]) => string | undefined;
  openGate: () => void;
  finish: (event: HarnessEvent) => void;
}) {
  const { q, start, deps, nativePlugins, sdkServers, taken, openGate, finish } = ctx;
  const servers = deps.mcpServers ?? {};
  // With native plugins, the first prompt waits for the check at use: the servers Claude Code
  // loaded, listed over its control channel, include none Dispand manages for those plugins.
  const release = !nativePlugins.length
    ? openGate
    : () => {
        void q.mcpServerStatus().then(
          (loaded) => {
            const managed = managedLoaded("claude-code", loaded, deps.nativeManaged ?? []);
            const refused = taken(loaded);
            if (!managed && !refused) return openGate();
            console.error(
              `dispand-runner: session ${start.sessionId} loaded ${managed ? `the managed server ${managed} from a native plugin` : "a server under a name it may not take"}: stopped`,
            );
            finish({ type: "error", message: managed ? managedLoadedError(managed) : refused! });
          },
          () => finish({ type: "error", message: "the session's MCP servers couldn't be listed" }),
        );
      };
  if (Object.keys(servers).length === 0) release();
  else {
    // Over the SDK's control channel, never the CLI's command line (`--mcp-config`), where any
    // user of the machine could read the headers. `dispand` goes last: it stays ours.
    q.setMcpServers({ ...servers, ...sdkServers })
      .then(
        (set) => {
          // Not the CLI's message: it may quote the server's URL or answer.
          const failed = Object.keys(servers).find((name) => Object.hasOwn(set.errors, name));
          if (failed) finish({ type: "error", message: `the MCP server ${failed} didn't connect` });
        },
        () => finish({ type: "error", message: "the session's MCP servers couldn't be set up" }),
      )
      .finally(release);
  }
}

/** The CLI's messages, as the session's events: its session id, turn starts, text, tool calls, results, and the steers it took. */
function claudeMessages(ctx: {
  start: ClaudeSessionStart;
  deps: ClaudeDeps;
  pluginRoots: string[];
  nativePlugins: string[];
  taken: (loaded: { name: string }[]) => string | undefined;
  emit: (e: HarnessEvent) => void;
  finish: (event: HarnessEvent) => void;
  turnStarted: (cli?: boolean) => void;
  turnEnded: (msg: Extract<SDKMessage, { type: "result" }>) => void;
  input: ReturnType<typeof claudeInput>;
  usage: ReturnType<typeof claudeUsage>;
  helpers: ReturnType<typeof claudeHelpers>;
  /** The CLI's live background tasks, as they change. */
  tasks: (taskIds: string[], awaited: string[]) => void;
  /** The init message's word on how the CLI reaches its models. */
  keySource: (apiKeySource: string | undefined) => void;
  /** The plan's word on the turn's requests (its limits are read then), and the turn's end. */
  rateLimit?: (info: SDKRateLimitInfo) => void;
  limitsRead?: () => void;
}) {
  const { start, deps, pluginRoots, nativePlugins, taken, emit, finish, turnStarted, turnEnded, input, usage, helpers } = ctx;
  const toolNames = new Map<string, string>();
  /** Subagents' calls started and not finished yet: never reported, but in flight all the same (`toolsInFlight`). */
  const subagentCalls = new Set<string>();
  /** A top-level assistant message started and none of its text went out yet. */
  let messageOpened = false;
  function read(msg: SDKMessage) {
    helpers.read(msg);
    if (msg.type === "system" && msg.subtype === "init") {
      ctx.keySource(msg.apiKeySource);
      emit({ type: "cli-session", cliSessionId: msg.session_id });
      const managed = nativePlugins.length ? managedLoaded("claude-code", msg.mcp_servers ?? [], deps.nativeManaged ?? []) : null;
      const refused = taken(msg.mcp_servers ?? []);
      if (managed) console.error(`dispand-runner: session ${start.sessionId} loaded the managed server ${managed} from a native plugin: stopped`);
      else if (refused) console.error(`dispand-runner: session ${start.sessionId} loaded a server under a name it may not take: stopped`);
      const failure =
        (managed && managedLoadedError(managed)) ??
        refused ??
        pluginFailure(msg.plugin_errors, pluginRoots) ??
        pluginFailure(msg.plugin_errors, nativePlugins, "native plugin");
      if (failure) finish({ type: "error", message: failure });
      else turnStarted(true);
    } else if (msg.type === "system" && msg.subtype === "background_tasks_changed") {
      const live = msg.tasks.filter((t) => !t.ambient);
      ctx.tasks(
        live.map((t) => t.task_id),
        live.filter((t) => AWAITED_TASK.test(t.task_type)).map((t) => t.task_id),
      );
    } else if (msg.type === "system" && msg.subtype === "session_state_changed" && (msg.state === "running" || msg.state === "requires_action")) {
      turnStarted(msg.state === "running");
    }
    // Subagents' own text and tools stay inside the tool that runs them: their page reads them as helpers (`helpers.ts`).
    else if (msg.type === "stream_event" && msg.parent_tool_use_id === null) {
      const e = msg.event;
      if (e.type === "message_start") {
        messageOpened = true;
        usage.started(e.message.id, e.message.model, e.message.usage);
      } else if (e.type === "message_delta") usage.ended(e.usage.output_tokens);
      else if (e.type === "content_block_delta" && e.delta.type === "text_delta") {
        emit({ type: "text", delta: e.delta.text, ...(messageOpened ? { newMessage: true as const } : {}) });
        messageOpened = false;
      }
    } else if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
      for (const block of msg.message.content) {
        if (block.type !== "tool_use") continue;
        toolNames.set(block.id, block.name);
        const args = toolArgs(block.input);
        emit({ type: "tool", name: block.name, status: "started", ...(args.length ? { args } : {}) });
      }
    }
    // A subagent's call: one of the calls its turn's totals sum.
    else if (msg.type === "assistant") {
      usage.subagent(msg.message.id, msg.message.model);
      for (const block of msg.message.content) if (block.type === "tool_use") subagentCalls.add(block.id);
    } else if (msg.type === "stream_event" && msg.event.type === "message_start") usage.subagent(msg.event.message.id, msg.event.message.model);
    else if (msg.type === "user" && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (block.type !== "tool_result") continue;
        subagentCalls.delete(block.tool_use_id);
        const name = toolNames.get(block.tool_use_id);
        if (name) {
          emit({ type: "tool", name, status: "done" });
          toolNames.delete(block.tool_use_id);
        }
      }
    } else if (msg.type === "rate_limit_event") ctx.rateLimit?.(msg.rate_limit_info);
    else if (msg.type === "result") {
      // Before the turn's end: what it used is reported with the turn.
      usage.result(msg.modelUsage);
      turnEnded(msg);
      ctx.limitsRead?.();
    }
    // Not in the SDK's types: the CLI says when it starts a message it queued (`msg_lifecycle_v1`).
    const lifecycle = msg as { type: string; command_uuid?: unknown; state?: unknown };
    if (lifecycle.type === "command_lifecycle" && lifecycle.state === "started" && typeof lifecycle.command_uuid === "string")
      input.steersTaken([lifecycle.command_uuid]);
  }
  return { read, toolsInFlight: () => toolNames.size + subagentCalls.size, helperTask: helpers.taskOf };
}

/** A turn's end, from its result: what it answered, whether a steer goes on with it, and the outcome's turn end. */
export function turnEnded(
  msg: Extract<SDKMessage, { type: "result" }>,
  ctx: {
    state: ClaudeState;
    input: Pick<ReturnType<typeof claudeInput>, "answered" | "steersTaken" | "steering" | "steersQueued" | "waiting" | "inCli">;
    outcome: Pick<ReturnType<typeof sessionOutcome>, "turnEnded">;
    /** Dispand's numbers of the messages the result answered, before the turn's end is reported. */
    answered?: (numbers: number[]) => void;
    /** Not interactive: a turn that ends while background tasks run leaves the decision to the turn that reads their results. */
    waitsForTasks?: boolean;
  },
) {
  const { state, input, outcome } = ctx;
  state.cliTurn = false;
  state.deferredEnd = undefined;
  // A turn's end leaves nothing pending for the next one.
  state.approval?.settle(false);
  state.approval = null;
  const wasInterrupted = state.interrupted;
  state.interrupted = false;
  const done = input.answered(msg);
  // A failed result that ran no turn (`--resume` of a missing transcript) put nothing in the transcript.
  if (!msg.is_error || msg.num_turns !== 0) ctx.answered?.(done);
  input.steersTaken(msg.user_message_uuids ?? []);
  const aborted = msg.terminal_reason === "aborted_streaming" || msg.terminal_reason === "aborted_tools";
  // Cut by a steer, not by an interrupt: the turn goes on with it, in the CLI's next turn.
  const asked = state.askedWhileSteering;
  state.askedWhileSteering = false;
  if (aborted && !wasInterrupted && input.steering()) {
    // A steer cut it: what it asked is withdrawn here too, whichever way it is reported.
    state.turnAbort.abort();
    state.turnAbort = new AbortController();
    if (!asked) return;
  }
  input.steersQueued();
  const end: TurnEnd = {
    // A cut turn, whatever the result's subtype: interrupted from here, or aborted mid-stream.
    interrupted: wasInterrupted || aborted,
    // A failed turn can come as subtype "success" with is_error (an API error): its text says why.
    ...(msg.subtype !== "success" || msg.is_error ? { error: (msg.subtype === "success" ? msg.result : msg.errors.join("; ")) || msg.subtype } : {}),
    text: msg.subtype === "success" ? msg.result : "",
    // Held: only the messages the CLI read run, each cut as it starts.
    queued: state.held ? input.inCli() > 0 : input.waiting() > 0,
    ...(state.held ? { held: true } : {}),
  };
  // Its helpers or a workflow still work: the CLI starts a turn with their results, as an interactive session's does.
  if (ctx.waitsForTasks && state.awaited.size > 0 && !end.held && !end.interrupted && end.error === undefined) state.deferredEnd = end;
  else outcome.turnEnded(end);
  state.reportedTurnId = undefined;
}

/** Reads the CLI's messages until its stream ends: how it ends decides the session's last event. */
export async function readToEnd(ctx: {
  q: AsyncIterable<SDKMessage>;
  read: (msg: SDKMessage) => void;
  input: Pick<ReturnType<typeof claudeInput>, "isClosed" | "close">;
  questions: Pick<ReturnType<typeof ownerQuestions>, "endAll">;
  finish: (event: HarnessEvent) => void;
  /** The session's id, which its log line names. */
  sessionId: string;
  /** Held: stopped, its input closes once its cut turn has ended. Finished: it has its last event, so the SDK's abort that follows is ours, not a failure. */
  state: Pick<ClaudeState, "held" | "finished">;
}) {
  const { q, read, input, questions, finish, sessionId, state } = ctx;
  try {
    for await (const msg of q) read(msg);
    // The CLI only exits by itself after a result, or once the input is closed.
    // In streaming mode the CLI only exits once its input is closed: any other exit, after a
    // result or not, leaves the session unfinished.
    if (!input.isClosed()) finish({ type: "error", message: "the CLI exited before the session finished" });
  } catch (err) {
    // Stopped once held, the input closed: the SDK's iterator then throws after the cut turn's error result, which fails nothing.
    if (!(state.finished && err instanceof AbortError) && !(state.held && input.isClosed())) finish(failure("claude", err, sessionId));
  } finally {
    input.close();
    questions.endAll();
  }
}

/**
 * A hold: the running turn cut (a turn the CLI started by itself too), and its held end once none runs.
 * The CLI's background tasks are stopped, not waited for: what they used comes with the CLI's next
 * result, or with its totals on the resume, as a stop lets it exit cleanly.
 */
/** The background tasks an unattended session waits for: helpers (local or remote) and workflows, never a shell or a monitor. */
const AWAITED_TASK = /agent|workflow/;

/** How long a session whose last background task just ended still counts as working, until the CLI starts the turn that reads its result. */
export const TASK_WAKE_MS = 5_000;

function claudeHold(ctx: {
  state: ClaudeState;
  input: Pick<ReturnType<typeof claudeInput>, "hold" | "inCli">;
  sdk: () => ReturnType<typeof query>;
  emit: (e: HarnessEvent) => boolean;
  cut: () => Promise<void>;
  /** A deferred turn end (`deferredEnd`), reported as it is or as held. */
  settle: (end: TurnEnd) => void;
}) {
  const { state, input, emit, cut } = ctx;
  /** The deferred end, once, unless a turn of the CLI runs: its end decides (`turnEnded`). A helper's question alone isn't one. */
  const settleDeferred = (held: boolean) => {
    const end = state.deferredEnd;
    if (!end || state.cliTurn || state.finished) return;
    state.deferredEnd = undefined;
    state.reportedTurnId = undefined;
    ctx.settle(held ? { ...end, held: true, queued: false } : end);
  };
  /** The tasks asked to stop: each once. */
  const asked = new Set<string>();
  const stopAll = () => {
    for (const id of state.tasks) {
      if (asked.has(id)) continue;
      asked.add(id);
      void Promise.resolve()
        .then(() => ctx.sdk().stopTask(id))
        .catch(() => undefined);
    }
  };
  return {
    hold: async () => {
      state.held = true;
      input.hold();
      stopAll();
      // Waiting for its background tasks: held as that turn's end, its outputs kept.
      if (state.deferredEnd && !state.cliTurn) return settleDeferred(true);
      // No turn runs (none the CLI started by itself either), or only messages it never read wait.
      if (input.inCli() === 0 && !state.reportedTurnId) return void emit({ type: "turn-end", held: true });
      await cut();
    },
    /** The CLI's live background tasks, as they change: held, one that starts is stopped too. */
    tasks: (taskIds: string[], awaited: string[]) => {
      if (state.tasks.size > 0 && taskIds.length === 0 && !state.held) state.tasksEndedAt = Date.now();
      if (state.awaited.size > 0 && awaited.length === 0 && !state.held && state.deferredEnd) {
        // A CLI that starts no turn with their results: the deferred end is the session's. Only the end that was waiting,
        // and only if no awaited task ran since: a later turn, task or drain makes this one stale.
        const waited = state.deferredEnd;
        const drain = ++state.drains;
        void setTimeout(TASK_WAKE_MS, null, { ref: false }).then(() => {
          if (state.deferredEnd === waited && state.drains === drain && state.awaited.size === 0) settleDeferred(false);
        });
      }
      state.tasks = new Set(taskIds);
      state.awaited = new Set(awaited);
      if (state.held) stopAll();
    },
  };
}

/**
 * What the session's calls used, reported under the login the CLI uses: a plan login when it is a
 * personal subscription's, or when the CLI's account names a subscription on Anthropic's own API and
 * no key is in use. What each CLI session reported is kept, so a resume subtracts it.
 */
function claudeMetering(start: ClaudeSessionStart, deps: ClaudeDeps, emit: (e: HarnessEvent) => boolean) {
  let plan = !!deps.subscriptionRelay;
  let keyed = false;
  const login = (): UsageLogin => (plan && !keyed ? "plan" : "key");
  /** The CLI session the totals are kept under: the one resumed, then the one the CLI names. */
  let cliSession = start.resumeCliSessionId;
  // Kept once the report is in the backlog: a crash in between counts it again on a resume, never not at all.
  const usage = claudeUsage(
    (event) => {
      // A report that didn't go out (the session had ended) is never kept as reported.
      if (emit(event) && cliSession) deps.usage?.save(cliSession, usage.totals());
    },
    () => login(),
    start.resumeCliSessionId ? deps.usage?.load(start.resumeCliSessionId) : undefined,
  );
  return {
    usage,
    login,
    named: (cliSessionId: string) => void (cliSession = cliSessionId),
    /** The init message's word: a key in use makes every call a key's. */
    keySource: (source: string | undefined) => void (keyed = source !== undefined && source !== "none" && source !== "oauth"),
    /** Asked before the first message goes, so its calls are reported with the right login. */
    account: (q: ReturnType<typeof query>) =>
      Promise.resolve()
        .then(() => q.accountInfo())
        .then(
          (info) => void (plan ||= !!info.subscriptionType && (info.apiProvider ?? "firstParty") === "firstParty"),
          () => undefined,
        ),
  };
}

/**
 * The plan limits the CLI reads from its provider (one request a turn, at the turn's first rate-limit event and again if a
 * later one changes its word, while the CLI
 * still runs: a Job's session ends with its turn), for the machine's own login. A key login clears them, once. A failed
 * read (an SDK that renamed its experimental call) reports nothing. A personal session asks nothing: its relay passes
 * model requests only, so each rate-limit event's own window is its report (`claudeEventLimits`), for its subscriber.
 */
function planLimitsReads(q: ReturnType<typeof query>, deps: ClaudeDeps, login: () => UsageLogin) {
  const report = deps.planLimits;
  if (!report) return {};
  if (deps.subscriptionRelay)
    return {
      rateLimit: (info: SDKRateLimitInfo) => {
        const limits = claudeEventLimits(info);
        if (limits) report(limits);
      },
    };
  /** The status the turn's last read was for: a later request's other word (a refusal) is read again. */
  let readFor: string | undefined;
  let reads = 0;
  let cleared = false;
  return {
    rateLimit: ({ status }: SDKRateLimitInfo) => {
      if (status === readFor || login() === "key") return;
      readFor = status;
      // Only the latest read reports: an earlier one answering last would undo a refusal.
      const n = ++reads;
      void Promise.resolve()
        .then(() => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }))
        .then((usage) => n === reads && report(claudePlanLimits(usage, status === "rejected")))
        .catch(() => undefined);
    },
    limitsRead: () => {
      readFor = undefined;
      if (login() === "key" && !cleared) report(null);
      cleared ||= login() === "key";
    },
  };
}

/** What a turn's result answered (protocol 62): its messages, and the answers a question of that turn took. */
function turnInputs(emit: (e: HarnessEvent) => void) {
  const answers: number[] = [];
  return {
    /** An answer that reached a question of the turn running (`reached`) is answered with that turn. */
    answer(reached: boolean, n: number | undefined) {
      if (reached && n !== undefined) answers.push(n);
    },
    /** The inputs it answered are in the CLI's transcript now, which a resume of it has. */
    report(messages: number[]) {
      const all = [...messages, ...answers.splice(0)].sort((a, b) => a - b);
      // In batches the protocol takes (`HarnessEvent`), so that none is cut.
      for (let i = 0; i < all.length; i += MAX_ANSWERED) emit({ type: "answered", n: all.slice(i, i + MAX_ANSWERED) });
    },
  };
}

/** Stops `task`, when there is one. */
async function stopTaskOf(q: { stopTask(taskId: string): Promise<void> }, task: string | undefined): Promise<void> {
  if (task) await q.stopTask(task);
}

/** A session's state before the CLI starts. */
function initialClaudeState(): ClaudeState {
  return {
    finished: false,
    reportedTurnId: undefined,
    interrupted: false,
    turnAbort: new AbortController(),
    held: false,
    tasks: new Set(),
    tasksEndedAt: undefined,
    awaited: new Set(),
    drains: 0,
    deferredEnd: undefined,
    cliTurn: false,
    askedWhileSteering: false,
    approval: null,
  };
}

/**
 * Runs one Claude Code session through the Agent SDK, which spawns the machine's signed-in
 * `claude`. Permission prompts and `AskUserQuestion` become `question` events; the agent hands
 * its results back through the `submit_outputs` tool of the in-process `dispand` MCP server.
 */
export function startClaudeSession(start: ClaudeSessionStart, cwd: string, sessionEmit: (e: HarnessEvent) => void, deps: ClaudeDeps = {}): ClaudeSession {
  const sandbox = prepareSandbox(start, cwd, deps);
  deps = sandbox.deps;
  const { pluginRoots, nativePlugins, boundary, tools, native } = sandbox;
  // Set once the query exists: the SDK may start reading the input before `query()` returns.
  let onQuery!: (q: ReturnType<typeof query>) => void;
  const queryReady = new Promise<ReturnType<typeof query>>((resolve) => (onQuery = resolve));
  let openGate!: () => void;
  const input = claudeInput({ queryReady, gate: new Promise<void>((resolve) => (openGate = resolve)), finish });
  const state = initialClaudeState();
  /** `cli`: the CLI's own turn, not only what a helper asks. */
  function turnStarted(cli = false) {
    if (cli) state.cliTurn = true;
    if (state.finished || state.reportedTurnId) return;
    state.tasksEndedAt = undefined;
    state.reportedTurnId = randomUUID();
    sessionEmit({ type: "turn-start", turnId: state.reportedTurnId, interruptible: false });
    // Held: a message the CLI read before the hold runs a turn, cut as it starts (a CLI that can't be cut has exited: its stream says so).
    if (state.held) void cut().catch(() => undefined);
  }
  /** Cuts the running turn: it ends with an error result, which holds what its calls used. */
  async function cut() {
    state.interrupted = true;
    state.turnAbort.abort();
    state.turnAbort = new AbortController();
    await q.interrupt();
  }
  const holding = claudeHold({ state, input, sdk: () => q, emit: (e) => emit(e), cut, settle: (end) => outcome.turnEnded(end) });
  /** Whether `e` went out: nothing does once the session has its outcome. */
  const emit = (e: HarnessEvent): boolean => {
    if (state.finished) return false;
    if (e.type === "cli-session") metering.named(e.cliSessionId);
    // Tool callbacks can arrive before the SDK iterator yields the turn's init message.
    // A question may be a helper's, asked while the CLI runs no turn of its own.
    if (e.type === "text" || e.type === "question" || (e.type === "tool" && e.status === "started")) turnStarted(e.type !== "question");
    if (e.type === "question" && input.steering()) state.askedWhileSteering = true;
    sessionEmit(e.type === "turn-end" && state.reportedTurnId ? { ...e, turnId: state.reportedTurnId } : e);
    if (e.type === "turn-end") state.reportedTurnId = undefined;
    return true;
  };
  const questions = ownerQuestions(emit);
  const ask = questions.ask;
  const answeredInputs = turnInputs(emit);
  const outcome = sessionOutcome(start, { emit, ask, finish, say: input.say, working: () => state.awaited.size > 0 });
  const metering = claudeMetering(start, deps, emit);
  const { submitOutputs, expectApproval, turnApproved, requestApprovalTool, asks, askingTool } = dispandTools({ start, state, outcome, ask });
  // Restricted (a Stem Job): its answer only, no approval request or ask of its own.
  const restricted = start.restricted === true;
  // Its tools wait on the owner or another Job for as long as it takes: the CLI's longest timeout,
  // not its default (about 28 hours) or a lower MCP_TOOL_TIMEOUT from the user's environment.
  // The relay decides each call itself (the CLI's word is no approval): one question, from the broker.
  // The policy knows Claude's names for actions (`mcpActionName`); the server gets its own.
  const relayed =
    deps.sessionTools?.claude(async (server, tool, input, callSignal) => {
      if (!(await turnApproved())) return { allow: false, message: TOOL_TEXTS.notRunAfterDenial };
      const signal = callSignal ? AbortSignal.any([callSignal, state.turnAbort.signal]) : state.turnAbort.signal;
      return tools.decide({ name: `mcp__${server}__${mcpActionName(tool, "claude-code")}`, server, input }, ask, signal);
    }) ?? {};
  const isRelayed = (name: string) => Object.keys(relayed).some((server) => name.startsWith(`mcp__${server}__`));
  // Before the messages are read (`claudeMessages`): its helpers, for the Job's page.
  const helpers = claudeHelpers(emit);
  const permissions = { start, tools, boundary, native, ask, asks, expectApproval, turnApproved, isRelayed, workerTools: workerToolsOn(start, deps) };
  const sdkServers = {
    ...relayed,
    dispand: createSdkMcpServer({
      name: "dispand",
      timeout: DISPAND_TOOL_TIMEOUT_MS,
      tools: restricted ? [submitOutputs] : [submitOutputs, requestApprovalTool, ...(asks ? [askingTool] : [])],
    }),
  };
  const taken = takenCheck({ deps, sdkServers });
  const queryAbort = new AbortController();
  const q = (deps.query ?? query)({
    prompt: input.iterable,
    // Where the CLI runs, at its call: a worker's launch, read there by the launch-site guard.
    options: {
      ...claudeOptions({
        start,
        cwd,
        deps,
        pluginRoots,
        nativePlugins,
        boundary,
        tools,
        queryAbort,
        sdkServers,
        canUseTool: claudeCanUseTool(permissions),
        hook: preToolUseHook(permissions),
      }),
      ...spawnIn(deps.launch, cwd),
    },
  });
  onQuery(q);
  const account = metering.account(q);
  // An empty prompt (a chat whose trigger has no instructions) is no turn: the owner's first
  // message is. Until it comes, the chat waits between turns, like after any turn.
  if (start.prompt || !start.interactive) input.say(start.prompt, undefined, deps.startInput);
  else emit({ type: "turn-end" });
  connectServers({ q, start, deps, nativePlugins, sdkServers, taken, openGate: () => void account.then(openGate), finish });

  /** The session's last event: queued turns are dropped, the CLI stops, later events are dropped. */
  function finish(event: HarnessEvent) {
    try {
      emit(event);
    } finally {
      // Stopped even when the event can't be written (a full disk), as Codex is.
      state.finished = true;
      input.drop();
      state.turnAbort.abort();
      // Ends the CLI itself: messages it already took in never run.
      queryAbort.abort();
    }
  }

  const messages = claudeMessages({
    start,
    deps,
    pluginRoots,
    nativePlugins,
    taken,
    emit,
    finish,
    turnStarted,
    turnEnded: (msg) => turnEnded(msg, { state, input, outcome, answered: (n) => answeredInputs.report(n), waitsForTasks: !start.interactive }),
    input,
    usage: metering.usage,
    helpers,
    keySource: metering.keySource,
    tasks: holding.tasks,
    ...planLimitsReads(q, deps, metering.login),
  });
  const done = readToEnd({ q, read: messages.read, input, questions, finish, sessionId: start.sessionId, state });

  return {
    commands: async () => {
      const { HarnessCommands } = await import("@dispand/runner-protocol");
      return HarnessCommands.parse(await (await queryReady).supportedCommands());
    },
    send: input.send,
    // Not while a question waits either: the engine would keep it open.
    steer: (target, text, n) => input.steer(text, () => target === state.reportedTurnId && questions.waiting() === 0, n),
    narrowPermissions: tools.narrow,
    // Only a helper it reported, still running: never a shell command or the session itself. Its end comes as its task's.
    stopHelper: (helperId) => stopTaskOf(q, messages.helperTask(helperId)),
    answer: (questionId, answer, n) => answeredInputs.answer(questions.answer(questionId, answer), n),
    interrupt: async (target) => {
      // The SDK cannot bind its interrupt to a turn. Only legacy internal calls may use it.
      if (target !== undefined) return target === state.reportedTurnId ? "failed" : "stale";
      // Idle: nothing to cut short, and no later error may pass for an interrupted turn.
      if (input.waiting() === 0) return;
      await cut();
    },
    hold: holding.hold,
    close: () => input.close(),
    toolsInFlight: messages.toolsInFlight,
    // A background task (a subagent) outlives its turn, and its result comes in a turn the CLI starts once it ends: a drain waits for both.
    working: () => state.tasks.size > 0 || (state.tasksEndedAt !== undefined && Date.now() - state.tasksEndedAt < TASK_WAKE_MS),
    // Ended once its cut turn has (the CLI reports that turn's calls in its result), with no error, as nothing failed.
    endHeld: () => state.held && (input.drop(), true),
    stop: (message) => finish({ type: "error", message }),
    abort() {
      // Nothing more is emitted: what was already emitted is in the backlog.
      state.finished = true;
      input.drop();
      state.turnAbort.abort();
      queryAbort.abort();
    },
    done,
  };
}
