import { skillCommands, skillInputs, skillsOff } from "./skills.ts";
import { installNativePlugins } from "./native-plugins.ts";
import { managedLoaded, managedLoadedError, type ManagedNative } from "../sandbox/native-plugins.ts";
import type { Launch } from "../sandbox/worker.ts";
import type { SessionTools } from "../sandbox/tools.ts";
// One Codex session: a `codex app-server` of its own, confined by Dispand's permission profile.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  ASK,
  ASK_INPUT_SCHEMA,
  askDescription,
  type CliRuleCall,
  type HarnessEvent,
  offersAsk,
  type QuestionPayload,
  REQUEST_APPROVAL,
  REQUEST_APPROVAL_DESCRIPTION,
  REQUEST_APPROVAL_INPUT_SCHEMA,
  type SessionStart,
  type ToolArg,
  toolArgs,
  TOOL_TEXTS,
  type PlanLimits,
} from "@dispand/runner-protocol";
import { CODEX_DENIAL_UNSUPPORTED, nativePermissions, nativeRuleForCall } from "../native-permissions.ts";
import { codexDenied, codexDeniedEdit, sandboxDenied } from "../boundary.ts";
import {
  askChoices,
  askTool,
  BypassRefused,
  type HarnessSession,
  MAX_WAITING_BYTES,
  ownerQuestions,
  requestApproval,
  sessionOutcome,
  type TurnEnd,
  waitingSize,
} from "../outcome.ts";
import { CONNECTOR_PLUGIN, CONNECTOR_SERVER, connectorLoadedError, isConnectorUrl, RESERVED_SERVERS } from "../mcp.ts";
import { toolPolicy } from "../tool-policy.ts";
import { fitsWhole } from "../sanitize.ts";
import { BYPASS_PROFILE, codexConfig, codexRules, PROFILE, STEERED_RULES_REFUSED } from "./config.ts";
import type { JsonValue } from "./protocol/serde_json/JsonValue.ts";
import type { RequestId } from "./protocol/RequestId.ts";
import type { ServerNotification } from "./protocol/ServerNotification.ts";
import type { ServerRequest } from "./protocol/ServerRequest.ts";
import type { CollabAgentTool } from "./protocol/v2/CollabAgentTool.ts";
import type { FileUpdateChange } from "./protocol/v2/FileUpdateChange.ts";
import type { SubAgentActivityKind } from "./protocol/v2/SubAgentActivityKind.ts";
import type { ThreadItem } from "./protocol/v2/ThreadItem.ts";
import type { Turn } from "./protocol/v2/Turn.ts";
import { CodexRpc } from "./rpc.ts";
import { failure, KILLED, Told } from "../failure.ts";
import { codexHelpers } from "./helpers.ts";
import { codexUsage } from "../usage.ts";
import { codexPlanLimits } from "../plan-limits.ts";

export type CodexSessionStart = Extract<SessionStart, { harness: "codex" }>;

export type CodexDeps = {
  /** The signed-in `codex` binary to run. */
  codexPath: string;
  /** This runner's own Dispand (its config's `server`): its connector is left out of an unsteered session (`connectorOff`). */
  dispand?: string;
  /** The folder `codexPath` is in, when the runner made it a copy (`CodexCopies`): no session writes there. */
  copiesDir?: string;
  /** Where it runs: a worker's launch (`sandbox/worker.ts`), else here. */
  launch?: Launch;
  /** The worker's model route through the supervisor (`Worker.openaiBaseUrl`). */
  modelBaseUrl?: string;
  /** A personal session's only model route: the supervisor's relay for its grant and the grant's token, which attaches the credential (`personal.ts`). */
  subscriptionRelay?: { url: string; grant: string };
  /** Takes Codex's plan limits after each turn (`plan-limits.ts`), null on a key login; a personal session's, its subscription's. */
  planLimits?: (limits: PlanLimits | null) => void;
  /** A sandboxed session's tools, connected by the supervisor: offered as dynamic tools, each call decided by the broker. */
  sessionTools?: SessionTools;
  /** Its environment, from `codexEnv`. */
  env?: NodeJS.ProcessEnv;
  /** From the machine's config: whether `bypassPermissions` may be used. */
  allowBypass?: boolean;
  /** What the session may never read or write (`machineConfigPaths`). */
  secrets: string[];
  /** This session's skill packages (`skills.ts` `writeSkills`): the folder holding them, and each package's root. */
  pluginsDir?: string;
  pluginRoots?: string[];
  /** The conversation's native plugins (the image only): its marketplace in the worker and their names, installed before the first turn. */
  nativePlugins?: { marketplacePath: string; names: string[]; requirements: { file: string; hookPrefix?: string }; roots: Record<string, string> };
  /** Each native plugin's names and the servers Dispand manages for it: checked against what Codex loaded (`managedLoaded`). */
  nativeManaged?: ManagedNative[];
  /** Where each plugin server of the session starts, by its name: paths in its arguments are read from there. */
  serverDirs?: Record<string, string>;
  /** Whether the session's tool grants are current, read at each call (`ToolPolicyOptions.current`). */
  permissionsCurrent?: () => boolean;
  /** The session's MCP servers (`mcp.ts` `codexMcpServers`): the config, and the header values for the app-server's environment. */
  mcp?: { servers: Record<string, JsonValue>; env: Record<string, string> };
  /** The name of Dispand's Job server among them, when the session has one: its tools run without a question. */
  jobServer?: string;
  /** With `jobServer`: the tools of the Job's tools server that run without a question, by their name there. */
  unasked?: string[];
  /** The packages also installed in Codex's home, verified the same, and their names there: the session uses its own copy (`nativeTwins`). */
  skillAliases?: { alias: string; namespace: string }[];
};

const SUBMIT_OUTPUTS = "submit_outputs";
const SUBAGENT_ASKS_PARENT =
  "You are a subagent: you can't ask the person. Return your question to the agent that started you; it decides whether to ask them.";
export const PROFILE_REFUSED = "Codex didn't apply Dispand's permission profile: remove sandbox_mode from ~/.codex/config.toml";

/** A server of the session's that Codex's own config.toml already names: the two can't both run. */
export const nativeNameRefused = (name: string) =>
  `A granted native plugin declares an MCP server named ${name}, like one of this session's own: rename it in the plugin`;
export const mcpNameRefused = (name: string) =>
  `Codex's config.toml already has an MCP server named ${name}, which this session needs: rename it in ~/.codex/config.toml`;

const isObject = (v: unknown): v is Record<string, JsonValue> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every type of item Codex reports, and the name its tool call goes out under, with what it was given (`itemArgs`), never
 * what it gave back. `null`: not reported as a tool call. `restricted-tools.test.ts` fails on a type missing here.
 */
export const ITEM_TOOLS: Record<ThreadItem["type"], string | null> = {
  commandExecution: "Shell",
  fileChange: "FileChange",
  webSearch: "WebSearch",
  imageView: "ViewImage",
  imageGeneration: "ImageGeneration",
  // `toolName` gives the name of the tool called instead.
  mcpToolCall: "mcp",
  dynamicToolCall: "dynamic",
  collabAgentToolCall: "collab",
  subAgentActivity: "subagent",
  // What was said, thought or planned, and what the session was given.
  userMessage: null,
  agentMessage: null,
  reasoning: null,
  plan: null,
  hookPrompt: null,
  functionCallOutput: null,
  // The thread's own course: it waits, shortens its context, or reviews.
  sleep: null,
  contextCompaction: null,
  enteredReviewMode: null,
  exitedReviewMode: null,
};

/**
 * A session's calls to its subagents, a start named as Claude Code's. Codex reports each once: on its older models as the
 * tool called, on the newer ones as what happened to the subagent (there, only `wait` is a tool).
 */
export const SUBAGENT_CALLS: Record<CollabAgentTool | SubAgentActivityKind, string | null> = {
  spawnAgent: "Agent",
  started: "Agent",
  sendInput: "SendMessage",
  sendMessage: "SendMessage",
  followupTask: "SendMessage",
  interacted: "SendMessage",
  wait: "WaitAgent",
  interruptAgent: "InterruptAgent",
  interrupted: "InterruptAgent",
  closeAgent: "CloseAgent",
  resumeAgent: "ResumeAgent",
  listAgents: "ListAgents",
  // The subagent ended by itself: nobody called it.
  completed: null,
};

function toolName(item: ThreadItem): string | null {
  if (item.type === "mcpToolCall") return `mcp__${item.server}__${item.tool}`;
  // A sandboxed session's tool, under the name it is asked about (`item/tool/call`): its Approval and its line are one call.
  if (item.type === "dynamicToolCall") return item.namespace ? `mcp__${item.namespace}__${item.tool}` : item.tool;
  if (item.type === "collabAgentToolCall") return SUBAGENT_CALLS[item.tool];
  if (item.type === "subAgentActivity") return SUBAGENT_CALLS[item.kind];
  return ITEM_TOOLS[item.type];
}

/** What a call was given, as its chat row shows it: the command, the files, the search or the task first. */
function itemArgs(item: ThreadItem): ToolArg[] {
  switch (item.type) {
    case "commandExecution":
      return [
        { name: "command", value: item.command },
        { name: "cwd", value: item.cwd },
      ];
    case "fileChange":
      return item.changes.map(({ path, kind }) => ({
        name: kind.type,
        value: kind.type === "update" && kind.move_path ? `${path} → ${kind.move_path}` : path,
      }));
    case "mcpToolCall":
    case "dynamicToolCall":
      return toolArgs(item.arguments);
    case "webSearch":
      return item.query ? [{ name: "query", value: item.query }] : [];
    case "imageView":
      return [{ name: "path", value: item.path }];
    case "imageGeneration":
      return item.revisedPrompt ? [{ name: "prompt", value: item.revisedPrompt }] : [];
    case "collabAgentToolCall":
      return item.prompt ? [{ name: "prompt", value: item.prompt }] : [];
    default:
      return [];
  }
}

/** What a session's parts change as its turns go: one record, so each part reads the current value. */
export type CodexState = {
  /** Set once the session has its outcome (result or error): nothing runs or is emitted after it. */
  finished: boolean;
  rpc: CodexRpc | undefined;
  threadId: string | undefined;
  /** A turn runs: from `turn/start` to its `turn/completed`. */
  running: boolean;
  turnId: string | undefined;
  /** Set by `interrupt()` during a turn: the turn it cuts short ends as interrupted. */
  interrupted: boolean;
  /** Aborted by `interrupt()`: withdraws the questions the cut turn was waiting for. */
  turnAbort: AbortController;
  /** Set by `close()`: the app-server stops once the running turn is done. */
  closing: boolean;
  /** Set by `hold()`: the running turn is cut, no other turn starts, and a stop ends the session quietly. */
  held: boolean;
  /** Subagents' running turns, by thread: one may outlive its parent's turn, so a hold cuts and waits for each. */
  others: Map<string, string>;
  /** Held, the session's cut turn, ended before its subagents' turns: their end is its held end. */
  heldTurn: string | undefined;
  /** The text of the turn's last agent message: its result. */
  lastText: string;
  /** Tool calls still waiting for their answer, by thread (the session's or a subagent's): its turn's end drops them. */
  toolCalls: Map<RequestId, string>;
  /** Unattended: the session's turn end while its subagents' turns ran, which stands once they have all ended (`settleDeferred`). */
  deferredEnd: TurnEnd | undefined;
};

/** A session's state before Codex starts. */
function initialState(): CodexState {
  return {
    finished: false,
    rpc: undefined,
    threadId: undefined,
    running: false,
    turnId: undefined,
    interrupted: false,
    turnAbort: new AbortController(),
    closing: false,
    held: false,
    others: new Map(),
    heldTurn: undefined,
    lastText: "",
    toolCalls: new Map(),
    deferredEnd: undefined,
  };
}

/**
 * Prepares a session before anything runs: whether it may run at all, what it may neither read nor
 * write, and the policies its tool calls go through.
 */
export function prepareSandbox(start: CodexSessionStart, cwd: string, deps: CodexDeps) {
  if (start.permissionMode === "bypassPermissions" && !deps.allowBypass) throw new BypassRefused();
  // A personal session runs only in a worker whose one model route is its grant's relay: never on the machine's own Codex login.
  if (start.grant && (!deps.subscriptionRelay || !deps.launch)) throw new Error("a personal session needs its worker and its relay");
  // A steered session asks before every command: Codex's own allow rules would skip the runner, so it doesn't start.
  if (start.steered && codexRules((deps.env ?? process.env).CODEX_HOME, cwd, !deps.launch)) throw new Told(STEERED_RULES_REFUSED);
  /** A limited Job (a Stem Job): `submit_outputs` and the Job's server, nothing else (`config.ts` `RESTRICTED`). */
  const restricted = start.restricted === true;
  const bypass = start.permissionMode === "bypassPermissions" && !restricted;
  /** What the session may neither read nor write, symlinks inside followed: its profile and file changes deny it. */
  const programs = new Set<string>();
  const denied = codexDenied(deps.secrets, programs);
  const mcpDenied = [...denied, ...codexDenied([join(cwd, ".claude"), join(cwd, ".codex"), join(cwd, ".mcp.json"), ...(deps.pluginRoots ?? [])])];
  const tools = toolPolicy(start, {
    harness: "codex",
    ...(deps.jobServer === undefined ? {} : { jobServer: deps.jobServer, unasked: deps.unasked ?? [] }),
    bypass,
    forbidden: mcpDenied,
    ...(deps.serverDirs ? { serverDirs: deps.serverDirs } : {}),
    ...(deps.permissionsCurrent ? { current: deps.permissionsCurrent } : {}),
  });
  const native = nativePermissions("codex", start.jobToken ? start.rules : undefined);
  return { restricted, bypass, denied, programs, tools, native };
}

/**
 * Everything that enters Codex as a user message, in one place: the messages waiting for the
 * running turn to end (and the limits on them), each one's `turn/start`, and steers.
 */
function codexInput(ctx: {
  start: CodexSessionStart;
  cwd: string;
  deps: CodexDeps;
  restricted: boolean;
  state: CodexState;
  stopCodex: AbortController;
  learnTurn: (id: string) => void;
  finish: (event: HarnessEvent) => void;
  emit: (e: HarnessEvent) => void;
  usage: ReturnType<typeof codexUsage>;
}) {
  const { start, cwd, deps, restricted, state, stopCodex, learnTurn, finish, emit, usage } = ctx;
  /** Counts `turn/start`s: a reply that comes back after its turn ended names no later turn. */
  let turnsStarted = 0;
  /**
   * Messages waiting for the running turn to end: each starts a turn of its own, in order. The prompt goes first, whatever arrives while the thread opens.
   * An empty prompt (a chat whose trigger has no instructions) is no turn: the owner's first message is.
   */
  const waiting: string[] = start.prompt || !start.interactive ? [start.prompt] : [];
  /**
   * Steers sent to the running turn, by their client id. One joined the turn once Codex shows its
   * user message; one the turn ended without (Codex drops it on an interrupt) is the next message.
   */
  const steers = new Map<string, { text: string; settle: (outcome: "steered" | "queued") => void }>();
  /** What waits (`waiting` and `steers`) counts for, kept as messages come and go: `admit` adds no rescan per message. */
  let bytes = waiting.reduce((sum, t) => sum + waitingSize(t), 0);

  /** Every message starts a turn, once the one running is done. */
  function say(text: string) {
    waiting.push(text);
    bytes += waitingSize(text);
    void nextTurn();
  }

  async function nextTurn() {
    if (state.finished || state.running || !state.rpc || !state.threadId) return;
    // Held: no other turn starts.
    const text = state.held ? undefined : waiting.shift();
    if (text === undefined) {
      if (state.closing) stopCodex.abort();
      return;
    }
    bytes -= waitingSize(text);
    state.running = true;
    state.lastText = "";
    const started = ++turnsStarted;
    try {
      const input = await inputOf(state.rpc, text);
      // Held while its skills were listed: it never goes, and the hold is answered here.
      if (state.held) {
        state.running = false;
        waiting.unshift(text);
        bytes += waitingSize(text);
        // Stopped meanwhile: it ends now that nothing runs.
        if (state.closing) stopCodex.abort();
        return heldOnceIdle(state, emit);
      }
      usage.sent(text);
      // Restricted: no environment, so no native tool (apply_patch included) reaches a file or a command.
      const { turn } = await state.rpc.request("turn/start", { threadId: state.threadId, input, ...(restricted ? { environments: [] } : {}) });
      if (state.running && started === turnsStarted) learnTurn(turn.id);
    } catch (err) {
      finish(failure("turn", err, start.sessionId));
    }
  }

  async function inputOf(rpc: CodexRpc, text: string) {
    const skills = text.startsWith("/") && !restricted ? await listSkills(rpc, cwd) : [];
    return skillInputs(text, skills, deps.skillAliases);
  }

  /** Whether the session may take `text` on top of what waits: past its bytes, it ends. */
  function admit(text: string): boolean {
    if (bytes + waitingSize(text) <= MAX_WAITING_BYTES) return true;
    // Every error is terminal for the engine, so the session ends with it.
    finish({ type: "error", message: "too much text waiting for the agent: the session was stopped" });
    return false;
  }

  return {
    say,
    nextTurn,
    /** Messages waiting for the running turn to end. */
    waiting: () => waiting.length,
    /** The turn ended without the steers on their way (Codex drops them on an interrupt): each is the next message. */
    steersQueued() {
      for (const [id, steer] of steers) {
        steers.delete(id);
        waiting.push(steer.text);
        steer.settle("queued");
      }
    },
    /** A user message of the thread's: the steer it shows, if any, joined the turn. */
    steerJoined(item: ThreadItem) {
      const steer = item.type === "userMessage" && item.clientId ? steers.get(item.clientId) : undefined;
      if (steer && item.type === "userMessage" && item.clientId) {
        steers.delete(item.clientId);
        bytes -= waitingSize(steer.text);
        steer.settle("steered");
      }
    },
    /** The session ends or closes: messages still waiting start no turn. */
    drop() {
      for (const text of waiting.splice(0)) bytes -= waitingSize(text);
    },
    send: (text: string) => {
      if (admit(text)) say(text);
    },
    steer: (target: string, text: string): Promise<"steered" | "queued"> => {
      if (!admit(text)) return Promise.resolve("queued");
      const codex = state.rpc;
      if (!state.running || target !== state.turnId || !codex || !state.threadId) {
        say(text);
        return Promise.resolve("queued");
      }
      const id = randomUUID();
      const thread = state.threadId;
      return new Promise((settle) => {
        steers.set(id, { text, settle });
        bytes += waitingSize(text);
        // Refused (the turn ended, or can't be steered): the next message, unless its end already made it one.
        void inputOf(codex, text)
          .then((input) => codex.request("turn/steer", { threadId: thread, expectedTurnId: target, clientUserMessageId: id, input }))
          .catch(() => {
            if (!steers.delete(id)) return;
            bytes -= waitingSize(text);
            say(text);
            settle("queued");
          });
      });
    },
  };
}

/** What Codex's server requests (approvals, questions, tool calls) are decided with. */
type RequestContext = {
  start: CodexSessionStart;
  cwd: string;
  deps: CodexDeps;
  restricted: boolean;
  bypass: boolean;
  denied: ReturnType<typeof codexDenied>;
  tools: ReturnType<typeof toolPolicy>;
  native: ReturnType<typeof nativePermissions>;
  ask: ReturnType<typeof ownerQuestions>["ask"];
  asks: boolean;
  outcome: ReturnType<typeof sessionOutcome>;
  state: CodexState;
  finish: (event: HarnessEvent) => void;
  fileChanges: Map<string, FileUpdateChange[]>;
  requestAborts: Map<RequestId, AbortController>;
};

/** Codex's server requests: each answered within the boundary, its question withdrawn when Codex resolves it or the turn is cut. */
function codexRequests(ctx: RequestContext) {
  const { start, ask, finish, native, state, requestAborts } = ctx;
  /** Command approvals already answered, by item and approval id. */
  const askedCommands = new Set<string>();

  /** Asks a permission question, unless the owner couldn't see it whole: null then, as when it is withdrawn or denied. */
  async function approve(payload: Extract<QuestionPayload, { kind: "permission" }>, signal: AbortSignal, call: CliRuleCall) {
    const remembers = start.jobToken && !start.steered ? nativeRuleForCall(call) : null;
    if (remembers) payload.remembers = remembers;
    if (!fitsWhole({ type: "question", questionId: "", payload })) return null;
    const answer = await ask(payload, signal);
    if (answer?.kind === "permission" && answer.remember && answer.decision === "deny") {
      finish({ type: "error", message: CODEX_DENIAL_UNSUPPORTED });
      return null;
    }
    if (remembers) native.remember(remembers, call, answer);
    return answer?.kind === "permission" && answer.decision !== "deny" ? answer.decision : null;
  }

  return async function onServerRequest(r: ServerRequest): Promise<unknown> {
    const withdrawn = new AbortController();
    requestAborts.set(r.id, withdrawn);
    // Any thread's call to the session's tools may wait for a person, a subagent's too (`HELPER_TOOLS`).
    const waits = r.method === "item/tool/call";
    if (waits) state.toolCalls.set(r.id, r.params.threadId);
    // Not awaited: the call is handled at once, with the turn it came in, whatever arrives meanwhile.
    const pause = waits && state.rpc ? paused(state.rpc, r.params.threadId) : undefined;
    try {
      return await handleRequest(r, AbortSignal.any([withdrawn.signal, state.turnAbort.signal]), { ...ctx, approve, askedCommands });
    } finally {
      requestAborts.delete(r.id);
      state.toolCalls.delete(r.id);
      void pause?.then((undo) => undo?.());
    }
  };
}

/**
 * Holds the thread's code-mode results while one of Dispand's tools runs, as Codex does for its own approvals: a script
 * awaiting `request_approval` would otherwise yield, and the model poll with `wait` (each a whole-context request) or end
 * its turn, which drops the call and the person's later answer. Counted: each pause is undone once, and only if made.
 */
async function paused(codex: CodexRpc, threadId: string): Promise<(() => void) | undefined> {
  const made = await codex.request("thread/increment_elicitation", { threadId }).then(
    () => true,
    () => false,
  );
  return made ? () => void codex.request("thread/decrement_elicitation", { threadId }).catch(() => undefined) : undefined;
}

/** How Codex shows a command it runs through a shell: a system one only, never one the agent could write. */
const THROUGH_SHELL = /^\/(?:usr\/)?bin\/(?:ba|z)?sh -l?c '([^']*)'$/;
/** `cat` of absolute paths, in words no shell expands. */
const CAT = /^cat((?: \/[\w./@%+=,:-]+)+)$/;

/**
 * Whether `command` only prints files of the session's skill packages, as Claude Code's Read of a skill file
 * does: `cat` of absolute paths, as is or through a system shell, each real path inside `pluginsDir`. Codex asks
 * about every other command (it keeps no list of read-only ones), and so does this: quotes, expansions,
 * redirects, operators, another program or a path outside. An approval doesn't say whether the command leaves the
 * sandbox, so this holds outside it too.
 */
export async function printsSkillFiles(command: string, pluginsDir: string | undefined): Promise<boolean> {
  const paths = CAT.exec(THROUGH_SHELL.exec(command)?.[1] ?? command)?.[1]
    ?.slice(1)
    .split(" ");
  if (!paths || !pluginsDir) return false;
  try {
    const root = await realpath(pluginsDir);
    for (const path of paths) {
      // As written too, with no `.` or `..`: a link on the way could lead elsewhere by the time `cat` opens it.
      if (normalize(path) !== path) return false;
      const inside = [relative(pluginsDir, path), relative(root, await realpath(path))];
      if (inside.some((rel) => !rel || rel.split(sep)[0] === ".." || isAbsolute(rel))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** One server request's answer. */
async function handleRequest(
  r: ServerRequest,
  signal: AbortSignal,
  ctx: RequestContext & {
    approve: (payload: Extract<QuestionPayload, { kind: "permission" }>, signal: AbortSignal, call: CliRuleCall) => Promise<"allow" | "allow-always" | null>;
    askedCommands: Set<string>;
  },
): Promise<unknown> {
  const { start, cwd, deps, restricted, bypass, denied, tools, native, ask, asks, outcome, state, fileChanges, approve, askedCommands } = ctx;
  switch (r.method) {
    case "item/commandExecution/requestApproval": {
      if (restricted) return { decision: "decline" };
      const p = r.params;
      // One question per command, whatever its approvalId: a second one for the same item is Codex offering to run it
      // again outside the sandbox ("retry without sandbox?"); additional permissions widen the profile: neither is asked.
      const extra = p.additionalPermissions && (p.additionalPermissions.network || p.additionalPermissions.fileSystem);
      if (extra) return { decision: "decline" };
      const call = {
        cli: "codex" as const,
        tool: "Shell",
        command: p.command ?? undefined,
        proposedExecpolicyAmendment: p.proposedExecpolicyAmendment ?? undefined,
        commandActions: p.commandActions ?? undefined,
      };
      const saved = native.decision(call);
      if (saved === "deny") return { decision: "decline" };
      if (bypass) return { decision: "accept" };
      if (askedCommands.has(p.itemId)) return { decision: "decline" };
      // The owner approves only what they see: input for a running terminal (`writeStdin`) or a command Codex doesn't name.
      if (p.kind !== "command" || !p.command) return { decision: "decline" };
      askedCommands.add(p.itemId);
      if (saved === "allow" || (await printsSkillFiles(p.command, deps.pluginsDir))) return { decision: "accept" };
      const input = { command: p.command, cwd: p.cwd ?? "", reason: p.reason ?? "" };
      // A steered session grants nothing for the rest of the session: Allow always is offered, and taken, as Allow.
      const always = !start.steered;
      const decision = await approve({ kind: "permission", toolName: "Shell", input, canAlwaysAllow: always }, signal, call);
      // Never an execpolicy or network amendment: they persist rules beyond the session.
      return { decision: decision === "allow-always" && always ? "acceptForSession" : decision ? "accept" : "decline" };
    }
    case "item/fileChange/requestApproval": {
      if (restricted) return { decision: "decline" };
      const changes = fileChanges.get(r.params.itemId) ?? [];
      const paths = changes.flatMap((c) => [c.path, ...(c.kind.type === "update" && c.kind.move_path ? [c.kind.move_path] : [])]);
      if (paths.length === 0 || paths.some((path) => codexDeniedEdit(cwd, path, denied))) return { decision: "decline" };
      const call = { cli: "codex" as const, tool: "FileChange" };
      const saved = native.decision(call);
      if (saved === "deny") return { decision: "decline" };
      if (bypass) return { decision: "accept" };
      if (saved === "allow") return { decision: "accept" };
      const input = { changes: changes.map((c) => ({ path: c.path, kind: c.kind, diff: c.diff })), reason: r.params.reason ?? "" };
      // Each change asks: "for the session" could let later changes skip this check.
      const decision = await approve({ kind: "permission", toolName: "FileChange", input, canAlwaysAllow: false }, signal, call);
      return { decision: decision ? "accept" : "decline" };
    }
    case "item/permissions/requestApproval":
      // More permissions widen the boundary: none is granted, and the owner isn't asked.
      return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput": {
      const asked = r.params.questions;
      // A secret never goes through Dispand; a restricted session asks nobody.
      if (restricted || asked.some((q) => q.isSecret)) return { answers: {} };
      const shown = asked.map((q) => ({
        question: q.question,
        header: q.header,
        options: [...(q.options ?? []).map((o) => ({ label: o.label, description: o.description })), ...(q.isOther ? [{ label: "Other" }] : [])],
        multiSelect: false,
      }));
      const chosen = await askChoices(ask, shown, signal);
      if (chosen === null || chosen === "indistinct") return { answers: {} };
      const answers: Record<string, { answers: string[] }> = {};
      asked.forEach((q, i) => {
        const a = chosen[i];
        if (a !== undefined) answers[q.id] = { answers: a };
      });
      return { answers };
    }
    case "mcpServer/elicitation/request": {
      const p = r.params;
      const decline = { action: "decline" as const, content: null, _meta: null };
      const meta = isObject(p._meta) ? p._meta : {};
      // Codex asks before each MCP tool call with an elicitation of no fields: it becomes a
      // permission question, as on Claude Code. Any other elicitation collects nothing.
      if (p.mode !== "form" || meta.codex_approval_kind !== "mcp_tool_call" || Object.keys(p.requestedSchema.properties).length > 0) return decline;
      const tool = typeof meta.tool_name === "string" ? meta.tool_name : "";
      if (restricted && p.serverName !== deps.jobServer) return decline;
      // Each call asks: Codex's "for the session" and "always" would persist beyond what the owner sees.
      const input = isObject(meta.tool_params) ? meta.tool_params : {};
      const decision = await tools.decide({ name: `mcp__${p.serverName}__${tool}`, server: p.serverName, input }, ask, signal);
      return decision.allow ? { action: "accept" as const, content: {}, _meta: null } : decline;
    }
    case "item/tool/call": {
      const p = r.params;
      // A sandboxed session's tool, its helpers' calls too: asked about as an MCP call, run by the supervisor only once allowed.
      const own = deps.sessionTools;
      if (own && p.namespace !== null && own.has(p.namespace, p.tool) && (!restricted || p.namespace === deps.jobServer)) {
        const input = isObject(p.arguments) ? p.arguments : {};
        const decision = await tools.decide({ name: `mcp__${p.namespace}__${p.tool}`, server: p.namespace, input }, ask, signal);
        // In the decision's own words: the owner's refusal, a disabled action, or grants waiting for a reconnect.
        if (!decision.allow) return { contentItems: [{ type: "inputText", text: decision.message }], success: false };
        try {
          const result = await own.call(p.namespace, p.tool, input, signal);
          const contentItems = (result.content as ToolContent[]).map((c) =>
            c.type === "image" && c.data
              ? { type: "inputImage" as const, imageUrl: `data:${c.mimeType ?? "image/png"};base64,${c.data}` }
              : { type: "inputText" as const, text: contentText(c) },
          );
          return { contentItems, success: result.isError !== true };
        } catch (err) {
          // The runner's words (`SessionTools.call`), not the server's: they may quote a credential it echoed.
          return { contentItems: [{ type: "inputText", text: (err as Error).message }], success: false };
        }
      }
      if (restricted && p.tool !== SUBMIT_OUTPUTS) return { contentItems: [{ type: "inputText", text: `unknown tool ${p.tool}` }], success: false };
      if (p.tool === REQUEST_APPROVAL && p.namespace === null && p.threadId === state.threadId) {
        const asked = typeof p.arguments === "object" && p.arguments !== null && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {};
        const outcome = await requestApproval(ask, asked, signal);
        return { contentItems: [{ type: "inputText", text: outcome.text }], success: outcome.ok };
      }
      // We decided a subagent asks the agent that started it, which decides whether to ask the person.
      if (p.tool === REQUEST_APPROVAL && p.namespace === null) {
        return { contentItems: [{ type: "inputText", text: SUBAGENT_ASKS_PARENT }], success: false };
      }
      // Dispand answers it (an agent's Job, or a person): the owner isn't asked about calling it.
      if (p.tool === ASK && asks && p.namespace === null && p.threadId === state.threadId) {
        const asked = typeof p.arguments === "object" && p.arguments !== null && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {};
        const outcome = await askTool(ask, asked, start, signal);
        return { contentItems: [{ type: "inputText", text: outcome.text }], success: outcome.ok };
      }
      if (p.tool !== SUBMIT_OUTPUTS || p.namespace !== null || p.threadId !== state.threadId) {
        return { contentItems: [{ type: "inputText", text: `unknown tool ${p.tool}` }], success: false };
      }
      const args = typeof p.arguments === "object" && p.arguments !== null && !Array.isArray(p.arguments) ? p.arguments : {};
      return { contentItems: [{ type: "inputText", text: await outcome.submit(args, signal) }], success: true };
    }
    default:
      throw new Error(`${r.method} is not handled by dispand-runner`);
  }
}

type ToolContent = { type: string; text?: string; data?: string; mimeType?: string; uri?: string; resource?: { uri: string; text?: string } };

/** What Codex reads of a result's part that isn't an image: as Dispand's HTTP tools say it (`summarize`, `packages/domain/src/tools/mcp.ts`). */
function contentText(c: ToolContent): string {
  if (c.type === "text") return c.text ?? "";
  if (c.type === "resource_link") return `[resource ${c.uri}]`;
  if (c.type !== "resource" || !c.resource) return `[${c.type}]`;
  const placeholder = `[resource ${c.resource.uri}]`;
  return c.resource.text ? `${placeholder}\n${c.resource.text}` : placeholder;
}

/** How long what a subagent uses waits for its model: budgets count it once it is reported. */
const MODEL_WAIT_MS = 2000;

/** Codex's notifications, as the session's events: items and their tools, text, and turns starting and ending. */
function codexNotifications(ctx: {
  start: CodexSessionStart;
  state: CodexState;
  input: ReturnType<typeof codexInput>;
  emit: (e: HarnessEvent) => void;
  finish: (event: HarnessEvent) => void;
  learnTurn: (id: string) => void;
  turnCompleted: (turn: Turn) => void;
  /** A subagent's turn ended, unheld. */
  subagentDone: () => void;
  fileChanges: Map<string, FileUpdateChange[]>;
  requestAborts: Map<RequestId, AbortController>;
  usage: ReturnType<typeof codexUsage>;
  helpers: ReturnType<typeof codexHelpers>;
}) {
  const { start, state, input, emit, finish, learnTurn, turnCompleted, subagentDone, fileChanges, requestAborts, usage, helpers } = ctx;
  /** The agent message item whose text went out last. */
  let textItem: string | undefined;
  const inFlight = new Map<string, string>();
  /** Subagents' calls started and not finished yet. */
  const othersInFlight = new Set<string>();

  function onNotification(n: ServerNotification) {
    if (n.method === "item/started" || n.method === "item/completed") {
      const { item } = n.params;
      // Every thread's (subagents' too): an approval may come from any of them.
      if (item.type === "fileChange") {
        if (n.method === "item/started") fileChanges.set(item.id, item.changes);
        else fileChanges.delete(item.id);
      }
      // A subagent's thread, and the model its calls are reported under.
      if (item.type === "subAgentActivity") usage.subagent(item.agentThreadId, item.model, item.kind === "started");
      // Its helper, for the Job's page: as its spawn call ends (with what it was asked), or as its activity says it started.
      if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && n.method === "item/completed")
        for (const id of item.receiverThreadIds) helpers.started(id, item.senderThreadId, undefined, item.prompt ?? undefined);
      if (item.type === "subAgentActivity" && item.kind === "started") helpers.started(item.agentThreadId, n.params.threadId, item.agentPath, undefined);
      const name = toolName(item);
      // Subagents' own text and tools stay inside the tool that runs them; their calls count in flight all the same, as a hold cuts their turns too.
      if (n.params.threadId !== state.threadId) {
        if (name && n.method === "item/started") {
          othersInFlight.add(item.id);
          helpers.call(n.params.threadId);
        } else othersInFlight.delete(item.id);
        return;
      }
      input.steerJoined(item);
      if (item.type === "agentMessage" && n.method === "item/completed") state.lastText = item.text;
      if (!name) return;
      if (n.method === "item/started") {
        inFlight.set(item.id, name);
        const args = itemArgs(item);
        emit({ type: "tool", name, status: "started", ...(args.length ? { args } : {}) });
      } else if (inFlight.delete(item.id)) emit({ type: "tool", name, status: "done" });
    } else if (n.method === "item/fileChange/patchUpdated") {
      fileChanges.set(n.params.itemId, n.params.changes);
    } else if (n.method === "item/reasoning/textDelta" || n.method === "item/reasoning/summaryTextDelta") {
      usage.streamed(n.params.threadId, n.params.delta);
    } else if (n.method === "thread/tokenUsage/updated") {
      usage.updated(n.params.threadId, n.params.turnId, n.params.tokenUsage.total, n.params.tokenUsage.last);
    } else if (n.method === "item/agentMessage/delta") {
      usage.streamed(n.params.threadId, n.params.delta);
      if (n.params.threadId !== state.threadId) return;
      // Each agent message is an item of its own: a message steered mid-turn comes between two of them.
      emit({ type: "text", delta: n.params.delta, ...(n.params.itemId !== textItem ? { newMessage: true as const } : {}) });
      textItem = n.params.itemId;
    } else if (n.method === "turn/started") {
      const { threadId, turn } = n.params;
      usage.started(threadId, turn.id);
      if (threadId === state.threadId) {
        if (state.running) learnTurn(turn.id);
      } else {
        state.others.set(threadId, turn.id);
        // Codex names a subagent's model only when asked, and may resume it on another one: asked as each of its turns starts.
        const answered = usage.asked(threadId);
        const named = (model: string | null) => guarded(n.method, () => answered(model));
        void state.rpc?.request("thread/read", { threadId }, (read) => named(read.thread.model)).catch(() => named(null));
        // A later answer still names the model of what comes after it.
        void setTimeout(MODEL_WAIT_MS, null, { ref: false }).then(named);
        // Held: a subagent's turn that starts now is cut as well.
        if (state.held) void state.rpc?.request("turn/interrupt", { threadId, turnId: turn.id }).catch(() => undefined);
      }
    } else if (n.method === "turn/completed") {
      // Codex drops the tool calls its thread's turn ends without answering, whatever turn a call came in (a code-mode
      // script can outlive its turn), and says nothing of them: their questions are withdrawn.
      for (const [id, threadId] of state.toolCalls) if (threadId === n.params.threadId) requestAborts.get(id)?.abort();
      // Before the turn's end: a cut response is reported with the turn.
      usage.ended(n.params.threadId, n.params.turn.status);
      if (n.params.threadId === state.threadId) turnCompleted(n.params.turn);
      else if (state.others.delete(n.params.threadId)) {
        helpers.turnEnded(n.params.threadId, n.params.turn.status);
        // Held while it waited for them: its deferred end, now held, goes through the outcome (its outputs kept).
        if (state.held && !state.deferredEnd) heldOnceIdle(state, emit);
        else subagentDone();
      }
    } else if (n.method === "serverRequest/resolved") {
      requestAborts.get(n.params.requestId)?.abort();
    }
  }

  /**
   * A throw while handling a notification would escape the app-server's stdout listener and end the runner with every
   * session on it. A notification this session can't follow (a Codex whose shapes differ) ends it.
   */
  function guarded(method: string, handle: () => void) {
    try {
      handle();
    } catch {
      // Ended already (by an earlier one, or its outcome): nothing left to stop or log.
      if (state.finished) return;
      console.error(`dispand-runner: session ${start.sessionId} got a codex ${method} notification it can't handle: stopped`);
      try {
        finish({
          type: "error",
          message: `codex sent a notification the runner can't handle (${method}): update dispand-runner, or use a Codex version it supports`,
        });
      } catch {
        // Its error couldn't be written either (a full disk): the session is stopped all the same, and the runner goes on.
        console.error(`dispand-runner: session ${start.sessionId}'s error couldn't be recorded`);
      }
    }
  }

  return {
    receive: (n: ServerNotification) => guarded(n.method, () => onNotification(n)),
    toolsInFlight: () => inFlight.size + othersInFlight.size,
  };
}

const listSkills = async (codex: CodexRpc, cwd: string) =>
  (await codex.request("skills/list", { cwds: [cwd], forceReload: true })).data.flatMap((entry) => entry.skills);

/** The thread's arguments for the app-server: its config (profile, MCP servers, plugins) and Dispand's dynamic tools. */
export function codexThreadOptions(ctx: {
  start: CodexSessionStart;
  cwd: string;
  deps: CodexDeps;
  restricted: boolean;
  bypass: boolean;
  denied: ReturnType<typeof codexDenied>;
  /** The programs of the Codexes running on the machine (`codexDenied`). */
  programs: ReadonlySet<string>;
  /** The MCP servers the user's config.toml names. */
  configured: string[];
  nativePrompts: Awaited<ReturnType<typeof installNativePlugins>>;
  /** The skills this thread goes without (`skillsOff`), by their `SKILL.md`. */
  without: string[];
  /** What leaves Dispand's connector out (`connectorOff`). */
  off?: ConnectorOff;
}) {
  const { start, cwd, deps, restricted, bypass, denied, programs, configured, nativePrompts, without } = ctx;
  const off = ctx.off ?? { servers: {}, plugins: {} };
  // Codex starts MCP servers alongside the first turn: the Job's own is required, so that turn
  // waits for the Job's tools (and the session fails if they can't start) instead of going without them.
  const job = deps.jobServer === undefined ? undefined : deps.mcp?.servers[deps.jobServer];
  const servers = isObject(job) ? { ...deps.mcp?.servers, [deps.jobServer!]: { ...job, required: true } } : { ...deps.mcp?.servers };
  // Restricted: every other MCP server of the user's config is off, the Job's alone stays. Steered: the user's are off too,
  // so MCP goes only through the servers the runner attaches.
  const mcpServers =
    restricted || start.steered ? { ...Object.fromEntries(configured.map((name) => [name, { enabled: false }])), ...servers } : { ...off.servers, ...servers };
  const plugins: Record<string, JsonValue> = { ...nativePrompts };
  for (const [id, entry] of Object.entries(off.plugins)) plugins[id] = entry;
  const overrides = {
    cwd,
    model: start.model ?? null,
    // Keep MCP approvals enabled even when native commands bypass questions.
    approvalPolicy: "untrusted" as const,
    approvalsReviewer: "user" as const,
    config: {
      ...codexConfig({
        ...(deps.modelBaseUrl ? { modelBaseUrl: deps.modelBaseUrl } : {}),
        ...(start.grant && deps.subscriptionRelay ? { subscriptionRelay: deps.subscriptionRelay } : {}),
        codexHome: (deps.env ?? process.env).CODEX_HOME,
        denied: sandboxDenied(denied, deps.codexPath, programs),
        ...(deps.pluginsDir ? { pluginsDir: deps.pluginsDir } : {}),
        ...(deps.copiesDir ? { copiesDir: deps.copiesDir } : {}),
        bypass,
        restricted,
        ...(start.steered ? { steered: true } : {}),
        ...(deps.sessionTools ? { helperTools: true } : {}),
        mcpServers,
      }),
      ...(start.effort ? { model_reasoning_effort: start.effort } : {}),
      ...(Object.keys(plugins).length ? { plugins } : {}),
      // Beside the skills the user turned off, which Codex reads from each layer (checked with codex 0.177.4).
      ...(without.length ? { skills: { config: without.map((path) => ({ path, enabled: false })) } } : {}),
    },
    developerInstructions: start.systemPrompt || null,
  };
  const approvalSpec = {
    type: "function" as const,
    name: REQUEST_APPROVAL,
    description: REQUEST_APPROVAL_DESCRIPTION,
    inputSchema: REQUEST_APPROVAL_INPUT_SCHEMA,
  };
  const spec = {
    type: "function" as const,
    name: SUBMIT_OUTPUTS,
    description: TOOL_TEXTS.submitOutputsDescription,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(start.expectedOutputs.map((f) => [f.name, { type: "string", description: f.description ?? f.name }])),
      required: start.expectedOutputs.map((f) => f.name),
      additionalProperties: false,
    },
  };
  // Only when the start offers it (`offersAsk`).
  const askSpec = { type: "function" as const, name: ASK, description: askDescription(start), inputSchema: ASK_INPUT_SCHEMA };
  return { overrides, approvalSpec, spec, askSpec };
}

/** Codex's sandbox tripping on the `AGENTS.md` or `AGENTS.override.md` another one put there. */
const PLACEHOLDER = /\bbwrap: .*\/AGENTS(\.override)?\.md\b/s;

/**
 * Opens a thread, again when Codex's sandbox trips on a placeholder of its own. While it opens one, Codex runs several
 * sandboxes at once in the session's folder. Each puts an empty file where the profile protects a missing `AGENTS.md`, and
 * removes it when it ends, so another can take it for a real one and find it gone (openai/codex#65781). No thread was
 * opened then, so trying again is safe.
 */
export async function pastPlaceholders<T>(open: () => Promise<T>, tries = 5): Promise<T> {
  try {
    return await open();
  } catch (err) {
    if (tries <= 1 || !PLACEHOLDER.test((err as Error).message)) throw err;
    return pastPlaceholders(open, tries - 1);
  }
}

/**
 * Opens the session's thread, its native plugins installed and its servers checked: what Codex
 * loaded may not take a name of the session's. Nothing when it stopped the session instead.
 */
async function openThread(
  codex: CodexRpc,
  ctx: {
    start: CodexSessionStart;
    cwd: string;
    deps: CodexDeps;
    restricted: boolean;
    bypass: boolean;
    denied: ReturnType<typeof codexDenied>;
    programs: ReadonlySet<string>;
    asks: boolean;
    emit: (e: HarnessEvent) => void;
    finish: (event: HarnessEvent) => void;
  },
): Promise<{ opening: string; model: string; provider: string } | void> {
  const { start, cwd, deps, restricted, bypass, denied, programs, asks, emit, finish } = ctx;
  // In the thread's own config, which nothing in the worker can rewrite: each native plugin's tools ask.
  const nativePrompts =
    deps.nativePlugins?.names.length && !restricted
      ? await installNativePlugins(codex, deps.nativePlugins.marketplacePath, deps.nativePlugins.names, {
          ...deps.nativePlugins.requirements,
          cwd,
          codexHome: (deps.env ?? process.env).CODEX_HOME ?? "",
          roots: deps.nativePlugins.roots,
        })
      : {};
  const roots = deps.pluginRoots ?? [];
  if (roots.length > 0) await codex.request("skills/extraRoots/set", { extraRoots: roots.map((root) => join(root, "skills")) });
  const without = deps.skillAliases?.length ? skillsOff(await listSkills(codex, cwd), deps.skillAliases).map((s) => s.path) : [];
  // Codex merges our servers key by key into a same-named one of the user's config.toml: a
  // stdio one fails the config, any other mixes its settings (headers, enabled) into ours.
  const ours = Object.keys(deps.mcp?.servers ?? {});
  const config = (await codex.request("config/read", { cwd })).config as { mcp_servers?: Record<string, unknown>; plugins?: Record<string, unknown> };
  const configured = Object.keys(config.mcp_servers ?? {});
  // Unsteered, the user's servers and plugins load: Dispand's connector among them stays out.
  const unsteered = !restricted && !start.steered;
  const off = unsteered ? connectorOff(config, deps.dispand) : undefined;
  // A reserved name is Dispand's alone, Job or not: a server of the user's taking it would get its exemptions.
  const clash = configured.find((name) => ours.includes(name) || RESERVED_SERVERS.includes(name));
  if (clash !== undefined) return finish({ type: "error", message: mcpNameRefused(clash) });
  const { overrides, approvalSpec, spec, askSpec } = codexThreadOptions({
    start,
    cwd,
    deps,
    restricted,
    bypass,
    denied,
    programs,
    configured,
    nativePrompts,
    without,
    ...(off ? { off } : {}),
  });
  // `Sessions` passes a CLI session id only for a thread the runner recorded for this run folder.
  const opened = await pastPlaceholders(() =>
    start.resumeCliSessionId
      ? codex.request("thread/resume", { threadId: start.resumeCliSessionId, ...overrides })
      : codex.request("thread/start", {
          ...overrides,
          dynamicTools: [...(restricted ? [spec] : [spec, approvalSpec, ...(asks ? [askSpec] : [])]), ...(deps.sessionTools?.codex() ?? [])],
        }),
  );
  // A `sandbox_mode` in the user's config.toml makes Codex ignore profiles: no turn runs then.
  if (opened.activePermissionProfile?.id !== (bypass ? BYPASS_PROFILE : PROFILE)) return finish({ type: "error", message: PROFILE_REFUSED });
  const opening = opened.thread.id;
  // Codex writes a new thread's rollout only once a turn starts: until then it can't be resumed (`turnLearner`).
  if (start.resumeCliSessionId) emit({ type: "cli-session", cliSessionId: opening });
  // Before any turn (no turn starts until `threadId` is set below): a managed server Codex
  // loaded from a native plugin would skip the relay.
  const loaded = unsteered || (deps.nativeManaged?.length && !restricted) ? await loadedServers(codex, opening) : [];
  // Checked at use: what `connectorOff` couldn't turn off stops the session, named.
  const connector = unsteered
    ? loaded.find(
        (server) =>
          server.runtimeStatus !== "disabled" && (isConnector(server, deps.dispand) || (!server.pluginId && Object.hasOwn(off?.servers ?? {}, server.name))),
      )
    : undefined;
  if (connector) {
    console.error(`dispand-runner: session ${start.sessionId} loaded Dispand's connector: stopped`);
    return finish({ type: "error", message: connectorLoadedError(connector.name) });
  }
  if (deps.nativeManaged?.length && !restricted) {
    const managed = managedLoaded("codex", loaded, deps.nativeManaged);
    if (managed) {
      console.error(`dispand-runner: session ${start.sessionId} loaded the managed server ${managed} from a native plugin: stopped`);
      return finish({ type: "error", message: managedLoadedError(managed) });
    }
    // Codex names a call's server only: a plugin's server named like one of the session's own
    // (the Job's, the agent's tools) would get its exemptions and unasked actions.
    const own = new Set([
      ...RESERVED_SERVERS,
      ...Object.keys(deps.mcp?.servers ?? {}),
      ...start.mcpServers.map((s) => s.name),
      ...(deps.sessionTools?.codex() ?? []).map((n) => n.name),
    ]);
    const clash = loaded.find((server) => server.pluginId !== null && own.has(server.name));
    if (clash) {
      console.error(`dispand-runner: session ${start.sessionId} loaded a native plugin's server named like its own ${clash.name}: stopped`);
      return finish({ type: "error", message: nativeNameRefused(clash.name) });
    }
  }
  return { opening, model: opened.model, provider: opened.modelProvider };
}

/** A server Codex lists (`mcpServerStatus/list`): with its plugin's id and its address's origin, if any. */
type Loaded = { name: string; pluginId: string | null; httpOrigin: string | null; runtimeStatus: string | null };

/** Every server Codex lists for the open thread `threadId`. */
async function loadedServers(codex: CodexRpc, threadId: string): Promise<Loaded[]> {
  const loaded: Loaded[] = [];
  let cursor: string | null = null;
  do {
    const page: { data: Loaded[]; nextCursor: string | null } = (await codex.request("mcpServerStatus/list", {
      threadId,
      detail: "toolsAndAuthOnly",
      ...(cursor ? { cursor } : {}),
    })) as never;
    loaded.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return loaded;
}

/** Whether a listed server is Dispand's connector: by its name, or a plugin's at its own Dispand's origin or of its own plugin. */
function isConnector(server: Loaded, dispand: string | undefined): boolean {
  if (server.name === CONNECTOR_SERVER) return true;
  if (!server.pluginId) return false;
  return server.pluginId.split("@")[0] === CONNECTOR_PLUGIN || (!!dispand && server.httpOrigin === new URL(dispand).origin);
}

/** The thread config that turns Dispand's connector off: configured servers and its own plugin. */
export type ConnectorOff = {
  servers: Record<string, { enabled: false }>;
  plugins: Record<string, { enabled: false }>;
};

/**
 * What an unsteered thread turns off, from its config alone (checked with codex 0.179.0): a configured server named like
 * the connector or at its own Dispand's `/mcp` or `/mcp/chatgpt` (`isConnectorUrl`), and Dispand's own plugin. Codex
 * tells a plugin's server's origin only by reaching it, and before the thread it would do so without the thread's
 * overrides (the account's apps included): one of those stops the session once the thread is open instead.
 */
export function connectorOff(config: { mcp_servers?: Record<string, unknown>; plugins?: Record<string, unknown> }, dispand: string | undefined): ConnectorOff {
  const off: ConnectorOff = { servers: {}, plugins: {} };
  for (const [name, server] of Object.entries(config.mcp_servers ?? {})) {
    const url = (server as { url?: unknown } | null)?.url;
    if (name === CONNECTOR_SERVER || (dispand && typeof url === "string" && isConnectorUrl(url, dispand))) off.servers[name] = { enabled: false };
  }
  for (const id of Object.keys(config.plugins ?? {})) if (id.split("@")[0] === CONNECTOR_PLUGIN) off.plugins[id] = { enabled: false };
  return off;
}

/** A turn's end, from `turn/completed`: the steers it ended without queued, the outcome's turn end, and the next message's turn. */
export function turnCompleted(
  turn: Turn,
  ctx: {
    state: CodexState;
    input: Pick<ReturnType<typeof codexInput>, "steersQueued" | "waiting" | "nextTurn">;
    outcome: Pick<ReturnType<typeof sessionOutcome>, "turnEnded">;
    /** Unattended: a turn that ends while subagents' turns run decides once they have ended. */
    waitsForOthers?: boolean;
  },
) {
  const { state, input, outcome } = ctx;
  if (!state.running || (state.turnId !== undefined && turn.id !== state.turnId)) return;
  state.running = false;
  state.deferredEnd = undefined;
  const wasInterrupted = state.interrupted;
  state.interrupted = false;
  input.steersQueued();
  const end: TurnEnd = {
    interrupted: wasInterrupted || turn.status === "interrupted",
    ...(turn.status === "failed" ? { error: turn.error?.message || "the turn failed" } : {}),
    text: state.lastText,
    // Held: the messages that wait start no turn.
    // Held: its end waits for its subagents' turns; else the messages waiting run next.
    queued: state.held ? state.others.size > 0 : input.waiting() > 0,
    ...(state.held ? { held: true } : {}),
  };
  // Its subagents still work: Codex starts no turn with their results, so the session waits for them, then ends as this turn did.
  if (ctx.waitsForOthers && state.others.size > 0 && !end.held && !end.interrupted && end.error === undefined && !end.queued) state.deferredEnd = end;
  else outcome.turnEnded(end);
  if (state.held) state.heldTurn = turn.id;
  state.turnId = undefined;
  void input.nextTurn();
}

/** The deferred turn end, once no turn runs, the session's nor a subagent's. */
function settleDeferred(state: CodexState, outcome: Pick<ReturnType<typeof sessionOutcome>, "turnEnded">) {
  const end = state.deferredEnd;
  if (!end || state.running || state.others.size > 0) return;
  state.deferredEnd = undefined;
  outcome.turnEnded(end);
}

/** Held, once no turn runs, the session's nor a subagent's: its held end, naming the session's cut turn if it ended first. */
function heldOnceIdle(state: CodexState, emit: (e: HarnessEvent) => void) {
  if (state.running || state.others.size > 0) return;
  emit({ type: "turn-end", held: true, ...(state.heldTurn ? { turnId: state.heldTurn } : {}) });
}

/** How long a session's start waits for Codex's `account/read`. */
const ACCOUNT_WAIT_MS = 10_000;

/** Whether Codex is signed in with a ChatGPT account; one that doesn't answer in time counts as a key's. */
async function chatGptLogin(codex: CodexRpc): Promise<boolean> {
  const read = await Promise.race([codex.request("account/read", { refreshToken: false }), setTimeout(ACCOUNT_WAIT_MS, null, { ref: false })]).catch(
    () => null,
  );
  return read?.account?.type === "chatgpt";
}

/** A hold: every running turn is cut, the session's and its subagents'; held at once when none runs. */
async function holdSession(state: CodexState, emit: (e: HarnessEvent) => void) {
  state.held = true;
  // Waiting for its subagents: that end, held, once their cut turns have ended.
  if (state.deferredEnd) state.deferredEnd = { ...state.deferredEnd, held: true, queued: false };
  for (const [threadId, turnId] of state.others) void state.rpc?.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
  if (state.running) await cutTurn(state);
  else if (!state.deferredEnd) heldOnceIdle(state, emit);
}

/** Cuts the running turn (an interrupt asked before its id is known goes once it is, `learnTurn`). */
async function cutTurn(state: CodexState) {
  state.interrupted = true;
  state.turnAbort.abort();
  state.turnAbort = new AbortController();
  if (state.rpc && state.threadId && state.turnId)
    await state.rpc.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }).catch(() => undefined);
}

/**
 * Learns the running turn's id, from `turn/start`'s reply or `turn/started`: an interrupt asked before it was known is
 * sent now. A new thread is reported with its first turn: Codex writes its rollout only then, and can't resume it before.
 */
function turnLearner(start: CodexSessionStart, state: CodexState, usage: ReturnType<typeof codexUsage>, emit: (e: HarnessEvent) => void) {
  let unreported = !start.resumeCliSessionId;
  return (id: string) => {
    if (state.turnId) return;
    state.turnId = id;
    if (unreported) emit({ type: "cli-session", cliSessionId: state.threadId! });
    unreported = false;
    usage.started(state.threadId!, id);
    emit({ type: "turn-start", turnId: id, interruptible: true });
    if (state.interrupted && state.rpc && state.threadId)
      void state.rpc.request("turn/interrupt", { threadId: state.threadId, turnId: id }).catch(() => undefined);
  };
}

/** Reports what still waits for its model as the runner stops. */
function settleAtStop(usage: ReturnType<typeof codexUsage>) {
  try {
    usage.settle();
  } catch {
    // It can't be written (a full disk): the session is stopped all the same.
  }
}

/**
 * Runs one Codex session: `codex app-server` in the run folder, with the `dispand` permission
 * profile (`config.ts`) and approval policy `untrusted`. Approvals and the agent's questions
 * become `question` events, within the boundary; the agent hands its results back through the
 * `submit_outputs` dynamic tool.
 */
/** The session's usage reports and its subagents' helpers: a helper shows its tokens once they are counted. */
function usageAndHelpers(emit: (e: HarnessEvent) => void, login: () => "plan" | "key", resumed: string | undefined) {
  const usage = codexUsage(emit, login, resumed, (threadId) => helpers.used(threadId));
  const helpers = codexHelpers(emit, (threadId) => usage.ofThread(threadId));
  return { usage, helpers };
}

export function startCodexSession(start: CodexSessionStart, cwd: string, sessionEmit: (e: HarnessEvent) => void, deps: CodexDeps): HarnessSession {
  const { restricted, bypass, denied, programs, tools, native } = prepareSandbox(start, cwd, deps);
  const state = initialState();
  const emit = (e: HarnessEvent) => {
    if (state.finished) return;
    // What was used comes before the end of the turn, or of the session.
    if (e.type === "turn-end" || e.type === "result" || e.type === "error") usage.settle();
    sessionEmit(e.type === "turn-end" && state.turnId ? { ...e, turnId: state.turnId } : e);
  };
  const questions = ownerQuestions(emit);
  const ask = questions.ask;
  /** Whether the session gets `ask` (`offersAsk`): never a restricted one. */
  const asks = offersAsk(start);
  /** Stops the app-server, while it starts or after. */
  const stopCodex = new AbortController();
  /** How Codex reaches its models: a plan login for a personal subscription's, or when its account is a ChatGPT one. */
  let plan = !!deps.subscriptionRelay;
  const { usage, helpers } = usageAndHelpers(emit, () => (plan ? "plan" : "key"), start.resumeCliSessionId);
  const learnTurn = turnLearner(start, state, usage, emit);
  const input = codexInput({ start, cwd, deps, restricted, state, stopCodex, learnTurn, finish, emit, usage });
  /** The changes of each file change item, as last reported: what its approval is about. */
  const fileChanges = new Map<string, FileUpdateChange[]>();
  /** Questions about server requests, withdrawn when Codex resolves the request itself. */
  const requestAborts = new Map<RequestId, AbortController>();

  /**
   * The plan limits Codex learns with each model response (`account/rateLimits/updated`): the machine's own login's, or a
   * personal session's subscription's, which `Sessions` sends for its subscriber alone. Only Codex's own bucket: another
   * names a model's. A key login clears them.
   */
  const reportLimits = deps.planLimits;
  function planLimitsUpdated(n: ServerNotification) {
    if (!reportLimits || !plan || n.method !== "account/rateLimits/updated") return;
    // Read as untyped: a shape this Codex doesn't send reports nothing, never throwing into the stdout listener all sessions share.
    const rateLimits = (n.params as Partial<typeof n.params> | undefined)?.rateLimits;
    if (!rateLimits || (rateLimits.limitId ?? "codex") !== "codex" || (!rateLimits.primary && !rateLimits.secondary && !rateLimits.rateLimitReachedType))
      return;
    // Sparse: the runner keeps what was last reported of a window it leaves out (`Sessions`).
    reportLimits(codexPlanLimits({ rateLimits, ordinaryUsageAllowed: null }));
  }

  function finish(event: HarnessEvent) {
    try {
      emit(event);
    } finally {
      // Stopped even when the event can't be written (a full disk): Codex never runs on unreported.
      state.finished = true;
      input.drop();
      state.turnAbort.abort();
      stopCodex.abort();
    }
  }

  const outcome = sessionOutcome(start, { emit, ask, finish, say: input.say, working: () => state.others.size > 0 });
  const requests = codexRequests({
    start,
    cwd,
    deps,
    restricted,
    bypass,
    denied,
    tools,
    native,
    ask,
    asks,
    outcome,
    state,
    finish,
    fileChanges,
    requestAborts,
  });

  const notifications = codexNotifications({
    start,
    state,
    input,
    emit,
    finish,
    learnTurn,
    turnCompleted: (turn) => turnCompleted(turn, { state, input, outcome, waitsForOthers: !start.interactive }),
    subagentDone: () => settleDeferred(state, outcome),
    fileChanges,
    requestAborts,
    usage,
    helpers,
  });

  const done = (async () => {
    try {
      const codex = await CodexRpc.spawn(deps.codexPath, { ...(deps.env ?? process.env), ...deps.mcp?.env }, cwd, stopCodex.signal, deps.launch);
      state.rpc = codex;
      codex.onNotification((n) => {
        planLimitsUpdated(n);
        notifications.receive(n);
      });
      codex.onServerRequest(requests);
      // Before any turn: its calls are reported with the right login.
      plan ||= await chatGptLogin(codex);
      const thread = await openThread(codex, { start, cwd, deps, restricted, bypass, denied, programs, asks, emit, finish });
      // It stopped the session before any turn.
      if (!thread) return;
      state.threadId = thread.opening;
      // A ChatGPT account pays for OpenAI's own provider only: another provider (a key's) is billed per call.
      if (thread.provider !== "openai") plan = !!deps.subscriptionRelay;
      if (!plan) reportLimits?.(null);
      usage.opened(thread.opening, thread.model, !start.resumeCliSessionId);
      if (!start.resumeCliSessionId) usage.sent(start.systemPrompt);
      // Until the owner's first message comes, the chat waits between turns, like after any turn.
      if (!start.prompt && start.interactive && input.waiting() === 0 && !state.held) emit({ type: "turn-end" });
      void input.nextTurn();
      await codex.exited;
      if (!state.finished && !state.closing)
        finish({ type: "error", message: codex.exitCode === 137 ? `Codex ${KILLED}` : "codex exited before the session finished" });
    } catch (err) {
      // Held, then ended while it started: its stop cut what was pending, which fails nothing.
      if (!(state.held && state.closing)) finish(failure("codex", err, start.sessionId));
    } finally {
      stopCodex.abort();
      await state.rpc?.exited;
      questions.endAll();
    }
  })();

  function close() {
    state.closing = true;
    input.drop();
    if (!state.running) stopCodex.abort();
  }

  return {
    commands: async () => {
      if (!state.rpc) throw new Error("Session starting");
      return skillCommands(await listSkills(state.rpc, cwd), deps.skillAliases);
    },
    send: input.send,
    steer: input.steer,
    narrowPermissions: tools.narrow,
    answer: questions.answer,
    interrupt: async (target) => {
      if (target !== undefined) {
        if (!state.running || target !== state.turnId || !state.rpc || !state.threadId) return "stale";
        try {
          await state.rpc.request("turn/interrupt", { threadId: state.threadId, turnId: target });
          // The reply may follow completion and the next turn's start.
          if (state.running && state.turnId === target) {
            state.interrupted = true;
            state.turnAbort.abort();
            state.turnAbort = new AbortController();
          }
          return "requested";
        } catch {
          return "failed";
        }
      }
      // Idle: nothing to cut short, and no later turn may pass for an interrupted one.
      if (!state.running) return;
      await cutTurn(state);
    },
    hold: () => holdSession(state, emit),
    // One subagent's running turn cut: Codex then reports its end, as its helper's.
    async stopHelper(helperId) {
      const turnId = state.others.get(helperId);
      if (helpers.running(helperId) && turnId) await state.rpc?.request("turn/interrupt", { threadId: helperId, turnId });
    },
    close,
    toolsInFlight: notifications.toolsInFlight,
    // From `turn/start` going out, before Codex says it started, and while a subagent's turn outlives the session's own.
    working: () => state.running || state.others.size > 0,
    // Ended once its cut turn has, with no error, as nothing failed.
    endHeld: () => state.held && (close(), true),
    stop: (message) => finish({ type: "error", message }),
    abort() {
      // Nothing more is emitted but what was used: what was already emitted is in the backlog.
      settleAtStop(usage);
      state.finished = true;
      input.drop();
      state.turnAbort.abort();
      stopCodex.abort();
    },
    done,
  };
}
