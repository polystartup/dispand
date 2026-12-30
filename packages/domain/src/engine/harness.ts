import type { Db, Tx } from "../db/client.ts";
import type { Answer, CheckRanMessage, CheckRunMessage, ClaudeSessionStart, Grant, HoldReason, SessionStart } from "@dispand/runner-protocol";
import type { AnsweredBy, MessageFile } from "../db/schema.ts";
import type { CloudKind } from "../harnesses/cloud.ts";
import type { Effort } from "../harnesses/model.ts";
import type { JobMemory } from "../memory/read.ts";
import type { Tooling } from "./tooling.ts";

export type AgentAnswerer = Extract<AnsweredBy, { type: "agent" }>;
export type InterruptOutcome = "requested" | "stale" | "failed";

/** A CLI harness as a session needs it (a snapshot of the `harnesses` row). Sessions always run in a per-run folder. */
export type CliHarness = {
  [K in SessionStart["harness"]]: {
    id: string;
    runnerId: string;
    kind: K;
    permissionMode: Extract<SessionStart, { harness: K }>["permissionMode"];
    model?: string;
    effort?: NonNullable<SessionStart["effort"]>;
  };
}[SessionStart["harness"]];

/**
 * A cloud harness as a session needs it: no key (it is opened at each model call) and no
 * settings (read at each call too). The model and effort are the agent's explicit overrides.
 */
export type CloudHarness = { id: string; type: "cloud"; kind: CloudKind; model?: string; effort?: Effort };

export type Harness = CliHarness | CloudHarness;

/** The `runnerId` of cloud step runs: their events come from the in-process `CloudRunner`. */
export const CLOUD_SOURCE = "cloud";

export function isCloud(h: Harness): h is CloudHarness {
  return "type" in h && h.type === "cloud";
}

/**
 * How a harness steers (`HarnessAdapter.steer`: a message joins the turn running now). Every
 * harness does, attachments included (a CLI gets them in its run folder before the text, a cloud
 * session with the message), and each says with `steer-result` once it took the message.
 * `interruptsTools`: steering stops the tools running in that turn. Claude Code takes a message at
 * once only by cutting its running turn (`priority: "now"`), and Dispand reports that and the turn
 * the CLI starts for it as one. Codex takes it beside them (`turn/steer`), a cloud session at its
 * next model call.
 */
export type Steering = { interruptsTools: boolean };

export function steering(h: Harness): Steering {
  return { interruptsTools: !isCloud(h) && h.kind === "claude-code" };
}

/**
 * What the engine decides about a session; the harness adds where and how it runs. `runKey` names a per-run directory.
 * Skills and MCP servers aren't sent yet: every start carries none.
 */
// No `grant`: a start's grant is issued for each launch (`runners/grants.ts`), never stored with the step.
export type StartParams = Omit<ClaudeSessionStart, "harness" | "cwd" | "permissionMode" | "model" | "effort" | "skills" | "mcpServers" | "memory" | "grant"> & {
  runKey: string;
  /**
   * A Job's memory as read for this start, for a runner session only: the harness sends it as
   * files within what the start's frame leaves. Never stored with the step.
   */
  jobMemory?: JobMemory;
  /** A Job limited to some tools of Dispand's (a Stem Job): it runs only where nothing else is offered, a cloud harness. */
  restricted?: true;
  /** A release-notes Job, whose input is a stranger's text: it asks no person in its own words (no `ask_user`, no `request_approval`). */
  asksNobody?: true;
  /**
   * `prompt` is a chat's conversation so far, for a fresh session on a runner that doesn't have it: no turn of its
   * own. What it is to answer is decided as the start goes (`SessionStarts.launchHere`). Never sent to the runner.
   */
  recap?: true;
  /** A fresh cloud chat seeds these earlier messages without starting a turn. */
  initialContext?: string;
};

/**
 * The row a session's input is built from (protocol 43): a chat message, or an answer (given as itself, or
 * as words: `orphaned`, as its sender read it).
 */
export type InputRow = { table: "messages"; id: string } | { table: "questions"; id: string; orphaned: boolean };

/**
 * A resume's start asks for a new number (protocol 43). It gets one only while the session's start is still
 * `expect`, the one the resume decided to replace: a start numbered since (another resume) refuses it. `carried`
 * runs in the transaction that gives the number `n`, once every input of the session never received is retired:
 * what the start carries in its prompt is recorded there.
 */
export type Renumber = { expect: number | null; carried(tx: Tx, n: number): Promise<void> };

/**
 * How the engine drives a harness, cloud or runner alike. Each call resolves true once the message reached
 * the harness, false when it couldn't (the runner is offline or catching up). Nothing is queued: the
 * engine resends what wasn't delivered when the runner is back (`Engine.reconcile`).
 *
 * A cloud session's harness took the message once it resolves true: it is delivered. A runner's
 * (protocol 43) numbers a session's start, chat messages and answers as it writes them (`input`, the
 * row each is built from), and true means written on the runner's connection, or on it already: the
 * session's `received` event, its receipt, is what makes it delivered.
 */
export interface HarnessAdapter<H extends Harness = Harness> {
  /**
   * `grant`: a personal action's, for this start only (a runner harness). Once written: the connection
   * it went on (the cloud runner's own), or true when none is named; false when it wasn't written (its
   * runner is away); null when it is not to go at all (its step stopped, its start was received, or
   * another resume numbered the session since).
   */
  /**
   * A runner's start goes again under its number while that number was never received, unless
   * `renumber` asks for a new one (a resume), given in the transaction it runs in.
   */
  start(harness: H, start: StartParams, grant?: Grant, renumber?: Renumber): Promise<string | boolean | null>;
  /**
   * Has a runner check a repository's commit (`check.run`, protocol 66): its reply, or thrown when none came
   * (offline, gone, timed out). Only a runner's adapter has one.
   */
  runCheck?(runnerId: string, msg: CheckRunMessage): Promise<CheckRanMessage>;
  /** Tells a runner to stop a check it runs (`check.stop`, protocol 67), without waiting: true once written. Only a runner's adapter has one. */
  stopCheck?(runnerId: string, requestId: string): Promise<boolean>;
  /** Closes a revoked runner's connection: its token no longer opens one. Only a runner's adapter has one. */
  disconnect?(runnerId: string): void;
  /** Whether this runner is connected now, as this process sees it; absent: taken as connected. */
  runnerOnline?(runnerId: string): boolean;
  /** Whether this runner is stopping (protocol 63, `runners.drain`): it takes no session until its next process's hello; absent: never. */
  runnerDraining?(runnerId: string): Promise<boolean>;
  /** `files`: what the person attached to this chat message, attachments of the session's Job. */
  send(sessionId: string, text: string, files?: MessageFile[], input?: InputRow): Promise<boolean>;
  /**
   * Sends a message that joins turn `turnId` while it runs, as `steering` says;
   * otherwise it goes like `send`, once either way. A `steer-result` event with `requestId` then
   * says whether it joined the turn (`steered`) or went as the next message (`queued`). `requestId`
   * is its chat message's id: a runner's adapter numbers that row.
   */
  steer?(sessionId: string, turnId: string, requestId: string, text: string, files?: MessageFile[]): Promise<boolean>;
  /**
   * Narrows a runner session's tool permissions to its grants (`read`, else read now), never wider than what its
   * session last had; stored, then sent unless `send` is false. True once sent. Sent only on the runner connection
   * `on` names (`connectionFor`, asked before `read`), else on the one ready when it reads.
   */
  narrowPermissions?(sessionId: string, db?: Db, read?: Tooling, send?: boolean, on?: string | null): Promise<boolean>;
  /** The runner connection a session's grants read now are for (`narrowPermissions`' `on`); null when none is ready. */
  connectionFor?(sessionId: string): Promise<string | null>;
  /** `by`: the agent that gave it (`inbox`), which the session is told with the answer; none for a person's. */
  answer(sessionId: string, questionId: string, answer: Answer, by?: AgentAnswerer, input?: InputRow): Promise<boolean>;
  /**
   * Whether the session's input numbered `n` is on its runner's connection already (written there, or
   * taken before its `hello`): a delivery asked for again sends nothing and checks nothing anew.
   * Only a runner's adapter numbers inputs.
   */
  onItsWay?(sessionId: string, n: number): Promise<boolean>;
  /**
   * What the session's inputs wait for on runner `source` (`RunnerHub.decided`): its connection's catch-up
   * deciding the session, while that catch-up runs; null when nothing is to wait for. Only a runner's adapter has one.
   */
  undecided?(source: string, sessionId: string): Promise<void> | null;
  /** The catch-up of `source`'s connection `connection` decided the session (`RunnerHub.decide`). */
  decide?(source: string, connection: string, sessionId: string): void;
  interrupt?(sessionId: string, turnId: string): Promise<InterruptOutcome>;
  /**
   * Holds a session at a limit (a runner's, protocol 42): its running turn is cut, it starts no
   * other, and a `held` turn-end says so once no call of its turns is in flight. `source`: where it runs.
   */
  holdSession?(sessionId: string, source: string, reason: HoldReason): Promise<boolean>;
  /** Stops one helper of a live session (protocol 70), `helperId` its session's own: true once its runner was told. */
  stopHelper?(sessionId: string, source: string, helperId: string): Promise<boolean>;
  /**
   * Ends the session now, whatever it is doing; true once the harness was told (or has no such
   * session). `source` is where it runs (a runner id, or `CLOUD_SOURCE`): its step may be gone.
   */
  stop(sessionId: string, source: string): Promise<boolean>;
}
