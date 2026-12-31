import { z } from "zod";
import { id, jsonObject, record, short, string, text } from "./bounds.ts";
import { Answer, HarnessEvent, HoldReason, InputNumber, OutputField } from "./harness.ts";
import { BrowserFrameMessage, BrowserWatchMessage } from "./browser.ts";
import { RunnerDiskMessage } from "./disk.ts";
import { RunnerDrainingMessage, RunnerHoldMessage } from "./drain.ts";
import { CheckRanMessage, CheckRunMessage, CheckStopMessage } from "./checks.ts";
import { PluginOperation, PluginReport } from "./plugins.ts";
import { MAX_RESULT_FILES } from "./files.ts";
import { isAttachmentPath, isMemoryPath } from "./paths.ts";
import { MAX_CLI_RULE_LENGTH } from "./rules.ts";
import { PlanLimitsMessage } from "./limits.ts";
import { NarrowHosts, SessionNarrowedMessage, SessionNarrowMessage } from "./narrow.ts";
import { Grant, SubscriptionRunnerToServer, SubscriptionServerToRunner, SubscriptionStatus } from "./subscriptions.ts";

export const EFFORTS = ["low", "medium", "high"] as const;
export const HarnessModels = z
  .array(z.object({ id: string(100).min(1), label: short().min(1), efforts: z.array(z.enum(EFFORTS)).max(EFFORTS.length).optional() }))
  .max(500);
export type HarnessModel = z.infer<typeof HarnessModels>[number];

export const HarnessCommands = z
  .array(
    z.object({
      name: string(256)
        .min(1)
        .regex(/^[^\s/]+$/),
      description: short(),
      sourceKey: string(128).optional(),
      nativeNamespace: string(256)
        .regex(/^[^\s/:]+$/)
        .optional(),
      aliases: z
        .array(
          string(256)
            .min(1)
            .regex(/^[^\s/]+$/),
        )
        .max(50)
        .optional(),
      builtin: z.boolean().optional(),
      /**
       * False: the machine's owner turned the skill off in Codex (protocol 49). Listed only so the server knows the
       * workspace skill it stands for, and offers neither. An older runner leaves such a skill out of its list; Claude
       * Code lists none its `skillOverrides` turn off.
       */
      enabled: z.boolean().optional(),
    }),
  )
  .max(1000);
export type HarnessCommand = z.infer<typeof HarnessCommands>[number];

/**
 * Sent by the runner as the `Dispand-Protocol` header when it connects. Bumped by every change to
 * the messages; the hub turns away runners older than `OLDEST_PROTOCOL_VERSION`.
 */
export const PROTOCOL_VERSION = 74;
/**
 * The oldest runner the hub still takes: every message the server sends is one it parses and honors,
 * and what it sends lacks only fields the server can do without (48 added a call's `args`, 49 a command's
 * `enabled`, 50 a usage report's `calls`, 51 the runner's `plan.limits`; 52 pairs through browser approval, `/runner/pair` and
 * `/runner/pair-collect`, which an already paired runner never calls; 53 a personal subscription's `plan.limits`, which the server sends nothing for; 56 `marksReadOnly`, whose marks from an older runner the server drops; 58 `files.fetch`, sent only to a runner on 58 or later, `FILES_FETCH_PROTOCOL`; 59 `files.send`, likewise, `FILES_SEND_PROTOCOL`; 60 changes no message, `SANDBOX_IMAGE_PROTOCOL`; 61 the runner's `runner.disk`; 63 a stopping runner's `runner.draining`, and `runner.hold`, sent only to a runner on 63 or later, `DRAIN_PROTOCOL`; 64 `browser.watch`, likewise from 64, `BROWSER_WATCH_PROTOCOL`; 65 relays a session's Git to the server, `GIT_RELAY_PROTOCOL`, and narrows a session once its Job holds private code, `session.narrow`, sent only to a runner on 65 or later; 66 `check.run`, sent only to a runner on 66 or later, `CHECK_PROTOCOL`; 67 `check.stop`, likewise from 67, `CHECK_STOP_PROTOCOL`; 68 a check through the Git gateway (`check.run`'s `gateway`), likewise from 68, `CHECK_GATEWAY_PROTOCOL`; 69 the runner's `helper` and `helper-text`; 70 `session.stopHelper`, sent only to a runner on 70 or later, `HELPER_STOP_PROTOCOL`; 71 changes no message, `NATIVE_VIEW_PROTOCOL`; 72 a question that remembers a `Workflow` rule, which an older server leaves unsaved; 73 shows the approval before it saves the pairing, `/runner/pair-collect` only, `PAIR_CONFIRM_PROTOCOL`; 74 bounds what waits for a session by its size alone, each message counted at 1 KiB at least, where an older runner also stops a session past 20 messages). A change an older runner can't parse or honor raises it to `PROTOCOL_VERSION`.
 */
export const OLDEST_PROTOCOL_VERSION = 47;
/** Whether the hub takes a runner that connects with protocol `version`. */
export const servedProtocol = (version: number) => version >= OLDEST_PROTOCOL_VERSION && version <= PROTOCOL_VERSION;
/** The first version whose runners mark an action read-only only as `marksReadOnly` does: an older runner's marks count for nothing. */
export const OPEN_WORLD_PROTOCOL = 56;
/**
 * The first version whose runners load from a native plugin only the parts its review screen lists (`plugin-parts.ts`),
 * reading every manifest file in `PLUGIN_MANIFESTS`: the server names native plugins only in a start to
 * one. An older runner would load parts the screen leaves out.
 */
export const NATIVE_VIEW_PROTOCOL = 71;
/**
 * The first version whose runners, collecting their pairing, show who approved it and for which workspace,
 * and save it only once their operator (or their expected approver) confirms: an older one is given its
 * token at once only when its approver may manage the workspace's runners.
 */
export const PAIR_CONFIRM_PROTOCOL = 73;
/** The first version whose runners take `files.fetch`: the server asks an older one for no file, and its agent is told to update it. */
export const FILES_FETCH_PROTOCOL = 58;
/** The first version whose runners take `files.send`: the server asks an older one for no file, and its agent is told to update it. */
export const FILES_SEND_PROTOCOL = 59;
/**
 * The first version known to take a runner tool's `sandbox.image` in its config: an older runner may refuse its whole
 * `config.json` with one, so the catalog holds such a tool's snippet back until a container runner is on this version.
 */
export const SANDBOX_IMAGE_PROTOCOL = 60;
/** The first protocol whose runners take `browser.watch` and send `browser.frame`: the server watches no older runner's browser. */
export const BROWSER_WATCH_PROTOCOL = 64;
/** From this version a runner relays its sessions' Git to the server (`/git/job/`): only a Job on such a runner is offered `checkout_repository`. */
export const GIT_RELAY_PROTOCOL = 65;

/**
 * A file's path in a session's run folder, as its agent names it to hand the file over (`files.send`): relative, its
 * folders and name plain (no empty, `.` or `..` part, no backslash or NUL), and never in `.dispand`, the runner's own, nor
 * in a CLI's config its sessions may not touch (`.claude`, `.codex`, `.mcp.json`, at any depth), in any case as a
 * case-insensitive file system finds them.
 */
export const RunFilePath = string(1024).refine(
  (path) => {
    const parts = path.toLowerCase().split("/");
    return (
      parts.every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\\") && ![".claude", ".codex", ".mcp.json"].includes(part)) &&
      parts[0] !== ".dispand"
    );
  },
  // What the agent reads when it gave an absolute or `./` path, as Claude Code often does.
  {
    error: "Give a path relative to your working folder, such as out/report.pdf: no leading / or ./, no .., and not in .dispand, .claude, .codex or .mcp.json.",
  },
);
/** The first version whose runners take a steered start (`steered`): the server sends steering text only to a session on one. */
export const STEERED_START_PROTOCOL = 46;
/**
 * The digest `messages.test.ts` computes over the messages' schemas: most changes to them fail that
 * test until this is set again, so whoever makes one bumps `PROTOCOL_VERSION`, and decides here
 * whether `OLDEST_PROTOCOL_VERSION` goes up with it (a runner before it can't parse or honor the change).
 */
export const PROTOCOL_DIGEST = "sha256:3a3bc15e3d606c87a701b5df39eb72a0e8a0c3071647dde6924ccb0b8dc0d8fc";

/** A message that isn't valid JSON or doesn't match the protocol. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/** Event seqs: any safe integer, stored in Postgres `bigint` columns (`runners.last_seq`, `runner_events.seq`). */
const MAX_SEQ = Number.MAX_SAFE_INTEGER;

/** The most sessions a runner runs at once: `hello` lists them all, starting ones included. */
export const MAX_LIVE_SESSIONS = 1000;

/** The name the runner gives Dispand's Job server among a session's MCP servers: its tools are `mcp__job__<tool>`. */
export const JOB_SERVER_NAME = "job";
/** The name of the second server a Job's session gets: its agent's tools reached by URL, called on Dispand's server. Their calls ask the owner. */
export const JOB_TOOLS_SERVER = "job_tools";

/** An MCP server name: one key of the CLI's `mcpServers`, never the runner's own `dispand` (submit_outputs) or `job` (the Job server). */
export const McpServerName = id()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((n) => n !== "dispand" && n !== JOB_SERVER_NAME && n !== JOB_TOOLS_SERVER, "reserved name");

/**
 * The name a session's MCP server gets in the CLI: words joined by single `_`, so never `__`
 * inside and never `_` at either end. A CLI names a tool `mcp__<server>__<tool>`: with such
 * names, only the server `job` gives tools that start with `mcp__job__` (`job__x` and `job_`
 * would too, and pass for the Job server's).
 */
const SessionServerName = McpServerName.regex(/^[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*$/, "a server name is words joined by single underscores");

/**
 * A plugin's stdio server on a runner (a runner tool added from a plugin): the tool's id, which
 * the runner fetches the plugin's files by (`GET /runner/plugins/<tool>`), the plugin's name, the
 * digest Dispand computed over those files and the launch entry of its `mcp.json`. The runner
 * starts it only when its own record (`allowedPlugins`) holds that name, the digest it computes
 * itself over the files it gets and that entry: nothing here is taken on trust.
 */
export const PluginServer = z.object({
  tool: id().regex(/^[A-Za-z0-9_-]{1,64}$/),
  // The standard's name rule (`allowedPlugins` holds no other): lowercase words, so a command a person copies with it never needs quoting.
  plugin: string(64).regex(/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  digest: string(71).regex(/^sha256:[0-9a-f]{64}$/),
  entry: z.strictObject({
    command: string(1024).min(1),
    args: z.array(string(4096)).max(100).optional(),
    env: record(string(4096), 50).optional(),
    cwd: string(1024).optional(),
  }),
});
export type PluginServer = z.infer<typeof PluginServer>;

/** The grants of a session's runner tool, whatever starts it. */
const ToolGrants = {
  /**
   * Actions of this server that run without a question, by their name
   * there. The runner makes the CLI's names itself (`mcp__<name>__<action>`), so nothing here
   * can name a command, a file tool or a server the runner didn't start from its own config.
   * Jobs may use agent or run grants; workflow sessions use explicit run grants only.
   */
  unasked: z.array(id()).max(500).optional(),
  /** Disabled actions, by their full server-local names. Denials only restrict access. */
  denied: z.array(id()).max(500).optional(),
};

/**
 * An MCP server a session gets: by URL (with its headers), one of the runner's own (`mcpServers`
 * in its config), or a plugin's stdio server the runner allowed (`PluginServer`).
 */
export const McpServerRef = z.discriminatedUnion("type", [
  z.object({
    name: SessionServerName,
    type: z.literal("http"),
    url: string(2048).check(z.url()),
    transport: z.enum(["streamable-http", "sse"]),
    headers: record(short(), 20),
  }),
  z.object({
    name: SessionServerName,
    type: z.literal("runner"),
    tool: McpServerName,
    ...ToolGrants,
  }),
  z.object({ name: SessionServerName, type: z.literal("plugin"), ...PluginServer.shape, ...ToolGrants }),
]);
export type McpServerRef = z.infer<typeof McpServerRef>;

/** One action (tool) an MCP server offers. */
export const McpAction = z.object({
  name: id(),
  description: short(),
  inputSchema: jsonObject(64 * 1024),
  /** The server's own claim (`marksReadOnly`): what a poll may read by default, and what runs unasked. */
  readOnly: z.literal(true).optional(),
});
export type McpAction = z.infer<typeof McpAction>;

/**
 * Whether a server's annotations mark an action read-only for Dispand's defaults: `readOnlyHint`
 * set, and `openWorldHint` not set. An action that reaches the open world (a fetch, a search) can
 * carry what a Job read out in its arguments, so it asks and isn't polled unless a person says so.
 * A missing `openWorldHint` counts as closed, against the spec's default (open): servers rarely
 * send it, and reading it as open would make nearly every read-only action ask.
 */
export const marksReadOnly = (annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean }) =>
  annotations?.readOnlyHint === true && annotations.openWorldHint !== true;

/** The name of a scope's index among a Job's memory files: never an entry's (`isMemoryPath`). */
export const MEMORY_INDEX = "MEMORY.md";
/** The most memory files one start carries. */
export const MAX_MEMORY_FILES = 10_000;

/**
 * One of a Job's memory files: its scope's folder (`workspace`, `agent` or `tables/<table id>`),
 * its path there (an entry's own, or the scope's index) and its text. The runner writes it under
 * the run folder's `.dispand/memory/<scope>/<path>`.
 */
export const MemoryFile = z.object({
  scope: id().regex(/^(workspace|agent|tables\/[A-Za-z0-9_-]+)$/),
  path: id().refine((p) => p === MEMORY_INDEX || isMemoryPath(p), "not a memory path"),
  text: text(),
});
export type MemoryFile = z.infer<typeof MemoryFile>;

/** A chat attachment the runner copies into the run folder: never a path a CLI reads as configuration. */
export const SessionFile = z.object({
  attachmentId: id().regex(/^[A-Za-z0-9_-]{1,64}$/),
  path: id().refine(isAttachmentPath, "not an attachment path"),
});
export type SessionFile = z.infer<typeof SessionFile>;

/** What every session start carries, whatever its CLI. */
const StartFields = {
  sessionId: id().min(1),
  // Sessions run only in a fresh folder the runner creates, `<root>/runs/<runKey>`: the key is
  // one path segment, never `..` or a separator.
  cwd: z.object({ mode: z.literal("per-run"), runKey: id().regex(/^[A-Za-z0-9_-]+$/) }),
  systemPrompt: text(),
  prompt: text(),
  // Each name is one key of the agent's submit_outputs input: a repeated one is refused.
  expectedOutputs: z
    .array(OutputField)
    .max(100)
    .refine((fields) => new Set(fields.map((f) => f.name)).size === fields.length, "duplicate output name"),
  interactive: z.boolean(),
  resumeCliSessionId: id().min(1).optional(),
  model: id().optional(),
  effort: z.enum(EFFORTS).optional(),
  /** Skill packages the runner fetches from Dispand, by id, naming its session (protocol 47); each name is one path segment. */
  skills: z.array(z.object({ packageId: id().min(1), name: id().regex(/^[a-zA-Z0-9_-]{1,64}$/) })).max(50),
  /**
   * The native plugins its agent was granted, each by the digest of its native revision: in the
   * container image, the runner fetches each plugin's files by id, keeps them only when they match
   * that digest, and mounts them read-only in the session's worker. A restricted session gets none.
   */
  nativePlugins: z
    .array(
      z.object({
        pluginId: id().regex(/^[A-Za-z0-9_-]{1,64}$/),
        digest: string(71).regex(/^sha256:[0-9a-f]{64}$/),
        /** Its MCP servers Dispand manages as tools: left out of the plugin as the CLI loads it, so only the relayed copy runs. */
        managedServers: z.array(string(100)).max(100),
      }),
    )
    .max(20)
    .optional(),
  mcpServers: z.array(McpServerRef).max(20),
  /**
   * The session works for a Job: the runner gives it Dispand's Job server (`/mcp/job` of the
   * runner's own configured server, never an address from this message) with this token, and
   * lets that server's tools run without a question. A token is all the server can say here.
   */
  jobToken: id()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  /** Native CLI rules are session snapshots, only for an authenticated Job. */
  rules: z.object({ allow: z.array(string(MAX_CLI_RULE_LENGTH)).max(200), deny: z.array(string(MAX_CLI_RULE_LENGTH)).max(200) }).optional(),
  /**
   * With a Job token: the tools of the Job's tools server (`job_tools`) that run without a
   * question, by their name there. The runner makes the CLI's names itself
   * (`mcp__job_tools__<name>`), so nothing here can name a command, a file tool or another
   * server's tool. It only spares prompts: the server decides alone whether a call runs.
   */
  unasked: z
    .array(
      id()
        .regex(/^[a-z0-9_-]{1,48}$/)
        .refine((n) => !n.includes("__"), "no double underscore"),
    )
    .max(500)
    .optional(),
  /**
   * Whom a Job's session may ask (its `ask` tool, `ask.ts`): agents, then people, by id with their
   * name and description; absent when none. The runner sends an ask only to an id listed here, or
   * to nobody named when `escalate` is on.
   */
  askTargets: z
    .array(z.object({ kind: z.enum(["agent", "person"]), id: id().min(1), name: short(), description: text() }))
    .max(100)
    .optional(),
  /** Whether a question may reach a person with nobody named (the agent may escalate). */
  escalate: z.boolean().optional(),
  /** Whether `ask` tells the agent to ask an agent before a person. */
  preferAgents: z.boolean().optional(),
  /**
   * A Job's memory as files, written read-only under the run folder's `.dispand/memory/`: absent
   * when none. No size cap of its own: the server fills them within what the frame leaves.
   */
  memory: z.array(MemoryFile).max(MAX_MEMORY_FILES).optional(),
  /**
   * A Job limited to some of Dispand's tools (a Stem Job): the session gets no native tool of the
   * CLI, no settings, skill, memory or MCP server but the Job's own (`job`), whatever else the
   * start holds. The runner enforces it, on Claude Code and on Codex.
   */
  restricted: z.literal(true).optional(),
  /**
   * A steered Job's session (protocol 46): its Job received outside text, which only a session started so may read. The
   * runner starts it the strictest it has, whatever else the start holds: no bypass and no edit-accepting mode, no saved
   * native rule but denials, no user settings, no native plugin, MCP only through the servers the runner attaches, and
   * no grant lasting the session. Every call but the CLI's read-only ones asks the owner.
   */
  steered: z.literal(true).optional(),
  /** A personal action on its subscriber's own CLI subscription (`subscriptions.ts`); absent for every other session. */
  grant: Grant.optional(),
  /**
   * The files of the chat messages a resume's prompt carries (protocol 44), as `session.send` carries a
   * message's: the runner copies them into the run folder before the CLI starts, and the prompt names their paths.
   */
  files: z.array(SessionFile).max(MAX_RESULT_FILES).optional(),
  /** A Job that holds private code (protocol 65, `session.narrow`): every worker of the session reaches outside only these hosts. */
  narrowed: NarrowHosts.optional(),
};

export const ClaudePermissionMode = z.enum(["default", "acceptEdits", "plan", "bypassPermissions"]);
export const CodexPermissionMode = z.enum(["default", "bypassPermissions"]);

/**
 * Everything the runner needs to start a CLI session. Strict (protocol 43): a runner refuses a start
 * holding a field it doesn't know, rather than start without what that field asks.
 */
export const SessionStart = z
  .discriminatedUnion("harness", [
    z.strictObject({ ...StartFields, harness: z.literal("claude-code"), permissionMode: ClaudePermissionMode }),
    z.strictObject({ ...StartFields, harness: z.literal("codex"), permissionMode: CodexPermissionMode }),
  ])
  .refine((start) => !start.rules || !!start.jobToken, "native rules require a Job token");
export type SessionStart = z.infer<typeof SessionStart>;
export type ClaudeSessionStart = Extract<SessionStart, { harness: "claude-code" }>;

/** A live session update can remove grants and add denials, never restore a removed server. */
export const SessionToolPermissions = z.object({
  name: SessionServerName,
  unasked: z.array(id()).max(500),
  denied: z.array(id()).max(500).optional(),
});
export type SessionToolPermissions = z.infer<typeof SessionToolPermissions>;

/**
 * The runner's CLIs, and the providers whose key it holds for its workers (`modelKeys`, names
 * only): a harness is usable with its provider's key whether or not its CLI is signed in.
 */
const RunnerClis = z.object({
  claude: id().optional(),
  codex: z.object({ version: id(), signedIn: z.boolean() }).optional(),
  modelKeys: z
    .array(z.enum(["anthropic", "openai"]))
    .max(2)
    .optional(),
  /** The personal subscriptions signed in on the supervisor, one per CLI at most. */
  subscriptions: z.array(SubscriptionStatus).max(2).optional(),
  /**
   * Each session's CLI runs in a sandboxed worker (the container image, protocol 40): its tools
   * reach it over the CLI's own channel, on Codex as dynamic tools a thread keeps from its start.
   */
  sandboxed: z.boolean().optional(),
});

export const ServerToRunner = z.discriminatedUnion("type", [
  z.object({ type: z.literal("clis.request"), requestId: id().min(1) }),
  z.object({ type: z.literal("commands.request"), requestId: id().min(1), harness: z.enum(["claude-code", "codex"]), sessionId: id().optional() }),
  z.object({ type: z.literal("models.request"), requestId: id().min(1), harness: z.enum(["claude-code", "codex"]) }),
  z.object({ type: z.literal("plugin.request"), requestId: id().min(1), operation: PluginOperation }),
  /**
   * `n` (protocol 43): the session's input number, on its start, its chat messages and its answers alike
   * (`InputNumber`). The runner takes each once, in order, and says so with a `received` event (`inputs.ts`).
   */
  z.object({ type: z.literal("session.start"), n: InputNumber, start: SessionStart }),
  z.object({ type: z.literal("session.permissions"), sessionId: id(), servers: z.array(SessionToolPermissions).max(50) }),
  /**
   * A chat message. `files`: what the person attached to it, which the runner fetches from
   * Dispand (`RUNNER_ATTACHMENTS_PATH`, by id) and writes at `path` in the run folder before the
   * text goes to the CLI; the text names those paths. Every path is `isAttachmentPath`.
   */
  z.object({
    type: z.literal("session.send"),
    sessionId: id(),
    n: InputNumber,
    text: text(),
    files: z.array(SessionFile).max(MAX_RESULT_FILES).optional(),
    /**
     * Steers: the message joins turn `turnId` while it runs, where the CLI can (protocol 33).
     * Otherwise (another turn or none runs, or the CLI can't steer) it goes as an ordinary
     * message. Either way it is taken once, and `steer-result` says which.
     */
    steer: z.object({ turnId: id().min(1), requestId: id().min(1) }).optional(),
  }),
  z.object({ type: z.literal("session.answer"), sessionId: id(), n: InputNumber, questionId: id(), answer: Answer }),
  /**
   * Cuts the session's running turn. `hold` (protocol 42): the server holds the session, which then starts no other
   * turn and says so with a `held` turn-end, at once when no turn runs. A hold cuts whatever turn runs, so it is never
   * targeted (Claude Code can't target an interrupt).
   */
  z
    .object({
      type: z.literal("session.interrupt"),
      sessionId: id(),
      turnId: id().min(1).optional(),
      requestId: id().min(1).optional(),
      hold: HoldReason.optional(),
    })
    .refine((message) => (message.turnId === undefined) === (message.requestId === undefined), "targeted interrupts require both turnId and requestId")
    .refine((message) => message.hold === undefined || message.turnId === undefined, "a hold is never targeted"),
  /** Ends the session now (its run was stopped): the CLI is stopped, and nothing is said back for a session that isn't running. */
  z.object({ type: z.literal("session.stop"), sessionId: id() }),
  /** Stops one helper of a live session (`HELPER_STOP_PROTOCOL`): the session and its turn go on, and its end comes as a `helper` event. */
  z.object({ type: z.literal("session.stopHelper"), sessionId: id(), helperId: id() }),
  z.object({ type: z.literal("ack"), seq: z.int().min(0).max(MAX_SEQ) }),
  /** Lists a runner tool's actions, its own server's (by name) or a plugin's (not numbered, not acked: a lost reply times out on the server). */
  z.object({ type: z.literal("tool.discover"), requestId: id().min(1), tool: z.union([McpServerName, PluginServer]) }),
  /**
   * Calls one action of a runner tool, for a poll, outside any session: the runner makes it only
   * for an action its own server marks read-only, or its config lists as pollable.
   */
  z.object({
    type: z.literal("tool.call"),
    requestId: id().min(1),
    tool: z.union([McpServerName, PluginServer]),
    action: id(),
    arguments: jsonObject(64 * 1024),
  }),
  /**
   * Copies a file a session's agent read (`files_read`) into its run folder, where a chat message's go (protocol 58): the
   * runner fetches it from `RUNNER_ATTACHMENTS_PATH` naming the session, which Dispand checks the Job may read now. Not
   * numbered, not acked: a lost reply times out on the server, and the agent may ask again.
   */
  z.object({ type: z.literal("files.fetch"), requestId: id().min(1), sessionId: id(), files: z.array(SessionFile).min(1).max(1) }),
  /**
   * Hands Dispand a file a session's agent made in its run folder (`files_save`, protocol 59): the runner reads it there,
   * a regular file only, reached without a link, and uploads it to `RUNNER_FILES_PATH/<requestId>`, which Dispand takes
   * only for this request's runner and session. Not numbered, not acked, like `files.fetch`.
   */
  z.object({ type: z.literal("files.send"), requestId: id().min(1), sessionId: id(), path: RunFilePath }),
  SessionNarrowMessage,
  RunnerHoldMessage,
  BrowserWatchMessage,
  CheckRunMessage,
  CheckStopMessage,
  ...SubscriptionServerToRunner,
]);
export type ServerToRunner = z.infer<typeof ServerToRunner>;

export const RunnerToServer = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("clis.replied"), requestId: id().min(1), clis: RunnerClis.optional(), error: short().min(1).optional() })
    .refine((msg) => (msg.clis === undefined) !== (msg.error === undefined), "provide either clis or error"),
  z.object({ type: z.literal("commands.replied"), requestId: id().min(1), commands: HarnessCommands.optional(), error: short().optional() }),
  z.object({ type: z.literal("models.replied"), requestId: id().min(1), models: HarnessModels.optional(), error: short().optional() }),
  z.object({ type: z.literal("plugin.replied"), requestId: id().min(1), report: PluginReport }),
  z.object({
    type: z.literal("hello"),
    runnerVersion: id(),
    clis: RunnerClis,
    /** The names of the runner's own MCP servers (`mcpServers` in its config). */
    tools: z.array(McpServerName).max(100),
    /** Every session the runner is starting or running, with the highest input number it took of each (protocol 43). */
    sessions: z.array(z.object({ id: id(), received: InputNumber })).max(MAX_LIVE_SESSIONS),
    /** The highest seq among the events the runner resends after this `hello` (0: none). */
    lastSeq: z.int().min(0).max(MAX_SEQ),
  }),
  z.object({ type: z.literal("event"), seq: z.int().min(1).max(MAX_SEQ), sessionId: id(), event: HarnessEvent }),
  /** The reply to `tool.discover`: its actions, or why they couldn't be listed. */
  z.object({ type: z.literal("tool.discovered"), requestId: id().min(1), actions: z.array(McpAction).max(200).optional(), error: short().optional() }),
  /**
   * The reply to `tool.call`: the result's MCP content, whether the action reported an error and
   * whether the server stopped at its own cap with more to give (`_meta.result_has_more`), or why
   * it wasn't called.
   */
  z.object({
    type: z.literal("tool.called"),
    requestId: id().min(1),
    content: z
      .array(jsonObject(1024 * 1024))
      .max(100)
      .optional(),
    isError: z.boolean().optional(),
    hasMore: z.boolean().optional(),
    error: short().optional(),
  }),
  /** The reply to `files.fetch`: its file is in place, or why not (in English, for the agent). */
  z.object({ type: z.literal("files.fetched"), requestId: id().min(1), error: short().optional() }),
  /** The reply to `files.send`, once its upload is done: or why not (in English, for the agent). */
  z.object({ type: z.literal("files.sent"), requestId: id().min(1), error: short().optional() }),
  SessionNarrowedMessage,
  /** A CLI's plan limits after a turn (protocol 51, `limits.ts`): the server keeps the latest per CLI. Not acked. */
  PlanLimitsMessage,
  RunnerDiskMessage,
  RunnerDrainingMessage,
  BrowserFrameMessage,
  CheckRanMessage,
  ...SubscriptionRunnerToServer,
]);
export type RunnerToServer = z.infer<typeof RunnerToServer>;

function parse<T>(schema: z.ZodType<T>, raw: string): T {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ProtocolError("Message is not valid JSON");
  }
  const result = schema.safeParse(json);
  if (!result.success) throw new ProtocolError(`Invalid message: ${z.prettifyError(result.error)}`);
  return result.data;
}

export function parseServerMessage(raw: string): ServerToRunner {
  return parse(ServerToRunner, raw);
}

export function parseRunnerMessage(raw: string): RunnerToServer {
  return parse(RunnerToServer, raw);
}
