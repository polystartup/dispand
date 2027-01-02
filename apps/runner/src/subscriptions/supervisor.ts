// Personal CLI subscriptions on the supervisor: each CLI's login in a home only the supervisor
// reads, what Dispand learns of it (who is signed in, as a digest), its renewal and its enrollment.
// No token, refresh token, sign-in link or provider code leaves this module: Codex's login is the
// CLI's own (`dispand-runner sign-in codex`), Claude Code's a long-lived token from `claude
// setup-token` kept here (`dispand-runner sign-in claude-code`), and the requests below return none.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerToServer, type ServerToRunner, type SubscriptionStatus } from "@dispand/runner-protocol";
import { CodexRpc } from "../codex/rpc.ts";
import { writeDurable } from "../durable.ts";
import type { Launch } from "../sandbox/worker.ts";

export type Harness = SubscriptionStatus["harness"];
type Enroll = Extract<RunnerToServer, { type: "subscription.enroll" }>;
type Enrolled = Extract<ServerToRunner, { type: "subscription.enrolled" }>;
type CliReply = Extract<RunnerToServer, { type: "clis.replied" }>;

/** The supervisor's login homes, in the runner's config folder: no worker mounts it and no session may touch it. */
export function subscriptionsDir(configDir: string): string {
  return join(configDir, "subscriptions");
}

/**
 * `env` for a harness's CLI on the supervisor's own login store, apart from the CLI's default home
 * (which the runner's other sessions use) and without the provider keys a shell may hold.
 */
export function subscriptionEnv(configDir: string, harness: Harness, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const rest = { ...env };
  for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])
    delete rest[key];
  const home = join(subscriptionsDir(configDir), harness);
  return harness === "codex" ? { ...rest, CODEX_HOME: home } : { ...rest, CLAUDE_CONFIG_DIR: home };
}

/** Claude Code's sign-in: its `claude setup-token` token, and the id this sign-in got when it was stored. */
export function claudeLoginPath(configDir: string): string {
  return join(subscriptionsDir(configDir), "claude-code", "token.json");
}

/** The login files of the supervisor's subscriptions: a poll's result never carries their values. */
export function subscriptionLogins(configDir: string): string[] {
  // The Claude Code login an earlier runner signed in there with `claude auth login`, while it may remain.
  return [
    join(subscriptionsDir(configDir), "codex", "auth.json"),
    claudeLoginPath(configDir),
    join(subscriptionsDir(configDir), "claude-code", ".credentials.json"),
  ];
}

const loginFile = (configDir: string, harness: Harness) =>
  harness === "codex" ? join(subscriptionsDir(configDir), "codex", "auth.json") : claudeLoginPath(configDir);

/** Whether `harness` has a login in the supervisor's store, whether or not it still serves. */
export function signedInHere(configDir: string, harness: Harness): boolean {
  return existsSync(loginFile(configDir, harness));
}

export type ClaudeLogin = { token: string; login: string };

/** Stores a Claude Code token (0600, in the supervisor-only folder) as a new sign-in: a new id, so an enrollment of the previous one serves nothing. */
export function writeClaudeLogin(configDir: string, token: string): void {
  mkdirSync(join(subscriptionsDir(configDir), "claude-code"), { recursive: true, mode: 0o700 });
  writeDurable(claudeLoginPath(configDir), JSON.stringify({ token, login: randomUUID() } satisfies ClaudeLogin), 0o600);
}

export function readClaudeLogin(configDir: string): ClaudeLogin | undefined {
  try {
    const raw = JSON.parse(readFileSync(claudeLoginPath(configDir), "utf8")) as Partial<ClaudeLogin>;
    return typeof raw.token === "string" && raw.token && typeof raw.login === "string" ? { token: raw.token, login: raw.login } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What Dispand binds for Claude Code: a digest of the sign-in's own id, never of the token. A
 * setup token can't read its account without the token itself going to another endpoint, so this
 * names the sign-in, not the provider account: a new sign-in needs a new enrollment.
 */
export function claudeIdentity(login: ClaudeLogin): SubscriptionStatus["identity"] {
  return identityDigest("claude-code-sign-in", login.login);
}

const codexSignedIn = (configDir: string) => join(subscriptionsDir(configDir), "codex.signed-in");

/** Marks a completed `dispand-runner sign-in codex`, which a renewal never does: part of the Codex stamp (`Subscriptions.keepOver`). */
export function markCodexSignIn(configDir: string): void {
  writeDurable(codexSignedIn(configDir), `${randomUUID()}\n`, 0o600);
}

/** Kept in the Codex login home: the login is a file there, never the OS keyring the machine's own Codex may share. */
export const CODEX_STORE_CONFIG = 'cli_auth_credentials_store = "file"\n';

/** What Dispand compares: the provider's user and account, together, as one digest. */
export function identityDigest(userId: string, accountId: string): SubscriptionStatus["identity"] {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify([userId, accountId]))
    .digest("hex")}`;
}

/**
 * An app-server on the supervisor's Codex store: stopped at `timeoutMs`, and killed a second later
 * if it ignored that, so its turn on the store (`Subscriptions.codexStore`) always ends. In a
 * process group of its own, killed whole: the image's `codex` is npm's launcher, whose child is
 * the app-server, and nothing it started may outlive the turn.
 */
export function storeServer(codexPath: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CodexRpc> {
  const launch: Launch = (command, args, o) => {
    const child = spawn(command, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const killAll = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is gone already.
      }
    };
    const late = setTimeout(killAll, timeoutMs + 1000).unref();
    // Before `CodexRpc` hears of the exit, and frees the store.
    child.once("exit", () => {
      clearTimeout(late);
      killAll();
    });
    return child;
  };
  return CodexRpc.spawn(codexPath, env, tmpdir(), AbortSignal.timeout(timeoutMs), launch);
}

/** The ChatGPT user and account Codex is signed in as, as a digest; undefined when it isn't signed in to ChatGPT. Throws when the read fails. */
async function codexIdentity(codexPath: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | undefined> {
  const rpc = await storeServer(codexPath, env, timeoutMs);
  try {
    const { account } = await rpc.request("account/read", { refreshToken: false });
    return account?.type === "chatgpt" ? await signedInAs(rpc) : undefined;
  } finally {
    await rpc.close();
  }
}

/** The ChatGPT user and account of the store's active session, as a digest. */
async function signedInAs(rpc: CodexRpc): Promise<string | undefined> {
  const { activeSessionId, sessions } = await rpc.request("accountSession/list", {});
  const active = sessions.find((s) => s.sessionId === activeSessionId);
  return active?.userId && active.selectedWorkspaceAccountId ? identityDigest(active.userId, active.selectedWorkspaceAccountId) : undefined;
}

/**
 * Codex's managed renewal in its own store: the reply says who is signed in, never with a token.
 * Returns who is signed in after it, with the login file's `stamp` then, when that stamp didn't move
 * while it was read: a write by anyone else in between makes it undefined, as a failed read does.
 */
async function codexRenew(
  codexPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  stamp: () => Promise<string>,
): Promise<{ stamp: string; identity: string } | undefined> {
  const rpc = await storeServer(codexPath, env, timeoutMs);
  try {
    const { account } = await rpc.request("account/read", { refreshToken: true });
    if (account?.type !== "chatgpt") throw new Error("not signed in to ChatGPT");
    const written = await stamp();
    // The renewal stands even when this read fails: it only decides whether the kept identity survives it.
    const identity = await signedInAs(rpc).catch(() => undefined);
    return identity && (await stamp()) === written ? { stamp: written, identity } : undefined;
  } finally {
    await rpc.close();
  }
}

/**
 * The enrollment Dispand bound for a harness on this runner, with the identity it bound: a grant
 * names it, and the relay serves only that identity's login. One per harness; a new one replaces it.
 */
export type Enrollment = { enrollmentId: string; identity: SubscriptionStatus["identity"] };
const enrollmentPath = (configDir: string, harness: Harness) => join(subscriptionsDir(configDir), `${harness}.enrollment.json`);

export function readEnrollment(configDir: string, harness: Harness): Enrollment | undefined {
  try {
    const raw = JSON.parse(readFileSync(enrollmentPath(configDir, harness), "utf8")) as Partial<Enrollment>;
    return typeof raw.enrollmentId === "string" && typeof raw.identity === "string" && /^sha256:[0-9a-f]{64}$/.test(raw.identity)
      ? { enrollmentId: raw.enrollmentId, identity: raw.identity }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Failed renewals in a row before the login is reported as needing a fresh sign-in, and renewal stops asking the provider. */
export const RENEWAL_ATTEMPTS = 3;

export type SubscriptionsOptions = {
  /** The runner's config folder: the logins live in its `subscriptions` folder. */
  configDir: string;
  /** The machine's `codex`, read at use. */
  codexPath: () => string | undefined;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

const NAMES: Record<Harness, string> = { codex: "Codex", "claude-code": "Claude Code" };

/** The supervisor's subscriptions: Codex's login and Claude Code's token. */
export class Subscriptions {
  private readonly options: SubscriptionsOptions;
  private renewing: Promise<boolean> | undefined;
  private failures = 0;
  /** Each login file's stamp when it stopped serving: a fresh sign-in changes it, and it serves again. */
  private readonly gaveUp = new Map<Harness, string>();
  private readonly asks = new Map<string, (reply: Enrolled) => void>();
  private store: Promise<unknown> = Promise.resolve();
  /** The last Codex identity a status read got, with the login file's stamp then: a read that fails reports it. */
  private lastCodex: { stamp: string; identity: SubscriptionStatus["identity"] } | undefined;
  /** Whether a status read got an answer since the start: until one does, a read that fails reports the enrolled identity. */
  private codexRead = false;

  constructor(options: SubscriptionsOptions) {
    this.options = options;
  }

  /**
   * Runs `use`, which opens an app-server on the Codex login store, alone: after every earlier
   * one, the status's reads, the renewal and each credential source's reads included. Codex may
   * renew a token on a read too, and a refresh token used twice ends the login. Each holds the
   * store until its app-server has exited, which `storeServer` bounds.
   */
  codexStore<T>(use: () => Promise<T>): Promise<T> {
    const turn = this.store.then(use);
    this.store = turn.catch(() => {});
    return turn;
  }

  private get codex() {
    const path = this.options.codexPath();
    return path ? { path, env: subscriptionEnv(this.options.configDir, "codex", this.options.env), timeoutMs: this.options.timeoutMs ?? 15_000 } : undefined;
  }

  private async stamp(harness: Harness = "codex"): Promise<string> {
    const s = await stat(loginFile(this.options.configDir, harness)).catch(() => undefined);
    if (!s) return "none";
    // shortcut: no ctime-level precision; a rewrite in the same millisecond with the same size looks unchanged (a sign-in is a person typing).
    const login = `${s.mtimeMs}:${s.size}`;
    return harness === "codex" ? `${login}|${await this.signInMark()}` : login;
  }

  /** The mark of the last completed `dispand-runner sign-in codex` (`markCodexSignIn`), which no renewal changes. */
  private async signInMark(): Promise<string> {
    const m = await stat(codexSignedIn(this.options.configDir)).catch(() => undefined);
    return m ? `${m.ino}:${m.mtimeMs}` : "none";
  }

  /** Whether the login there is now stopped serving (renewal gave up, or the provider refused Claude's token); a new login clears it. */
  async givenUp(harness: Harness = "codex"): Promise<boolean> {
    const gaveUp = this.gaveUp.get(harness);
    if (gaveUp === undefined) return false;
    if (gaveUp === (await this.stamp(harness))) return true;
    this.gaveUp.delete(harness);
    if (harness === "codex") this.failures = 0;
    return false;
  }

  /**
   * The provider refused Claude Code's token: it has no renewal, so it serves nothing more until
   * the person signs in again, and the status says so once.
   */
  async refused(harness: "claude-code"): Promise<void> {
    if (await this.givenUp(harness)) return;
    this.gaveUp.set(harness, await this.stamp(harness));
    console.error("dispand-runner: the provider refused the Claude Code subscription's token: sign in again with `dispand-runner sign-in claude-code`");
  }

  /**
   * The statuses for `hello` and `clis.replied`, read now. A Codex read that fails (an error, a
   * timeout) is never a sign-out, which would end its enrollment: it reports the last identity read
   * from the same login file (nothing after a new login), or before any since the start, the one
   * enrolled here: the next read that works says whether it still is.
   * `fresh`: only what this read got, for an enrollment, which binds who is signed in now.
   */
  async status(fresh = false): Promise<SubscriptionStatus[]> {
    const out: SubscriptionStatus[] = [];
    const codex = this.codex;
    if (codex && (await this.stamp()) !== "none") {
      // The login file's stamp around the read, in its turn on the store: a renewal queued before it changes neither.
      const read = await this.codexStore(async () => {
        const before = await this.stamp();
        const identity = await codexIdentity(codex.path, codex.env, codex.timeoutMs);
        return { identity, before, after: await this.stamp() };
      }).catch(() => undefined);
      // Signed out is what a read says; a failed one keeps the last word on this login file. A
      // read the login changed under is reported, never kept.
      if (read) {
        this.codexRead = true;
        this.lastCodex = read.identity && read.before === read.after ? { stamp: read.after, identity: read.identity } : undefined;
      }
      let identity = read?.identity;
      if (!read && !fresh) {
        const stamp = await this.stamp();
        const last = this.lastCodex;
        identity = this.codexRead ? (last?.stamp === stamp ? last.identity : undefined) : readEnrollment(this.options.configDir, "codex")?.identity;
      }
      if (identity) out.push({ harness: "codex", identity, signInNeeded: await this.givenUp() });
    }
    const claude = readClaudeLogin(this.options.configDir);
    if (claude) out.push({ harness: "claude-code", identity: claudeIdentity(claude), signInNeeded: await this.givenUp("claude-code") });
    return out;
  }

  /** A credential source of `harness` stopped serving: says so here, and tells Dispand at once (`report`). */
  async signInNeeded(harness: Harness, send: (msg: CliReply) => boolean): Promise<void> {
    console.error(`dispand-runner: the personal ${harness} subscription can't serve its enrollment: sign in again with \`dispand-runner sign-in ${harness}\``);
    await this.report(send);
  }

  /**
   * Tells Dispand the statuses now (an unasked `clis.replied` with them alone) instead of at the
   * next report: when a credential source stops serving, and when it serves again. Only with every
   * subscription enrolled here in it: a report without one (its read failed, or it signed out)
   * would end its enrollment, which the next `hello` or refresh settles instead.
   */
  async report(send: (msg: CliReply) => boolean): Promise<void> {
    const status = await this.status();
    const enrolled = (["codex", "claude-code"] as const).filter((h) => readEnrollment(this.options.configDir, h));
    if (enrolled.every((h) => status.some((s) => s.harness === h))) send({ type: "clis.replied", requestId: randomUUID(), clis: { subscriptions: status } });
  }

  /**
   * Renews the Codex login in the supervisor: one provider call however many ask at once.
   * `served` says whether the renewed login serves (Codex reports the account even when its
   * refresh failed): one that doesn't is a failure. After `RENEWAL_ATTEMPTS` failures in a row,
   * none at all until the person signs in again, and the status says so: one sign-in request,
   * never a retry loop.
   */
  renew(served: () => Promise<boolean> = () => Promise.resolve(true)): Promise<boolean> {
    this.renewing ??= this.renewOnce(served).finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  private async renewOnce(served: () => Promise<boolean>): Promise<boolean> {
    const codex = this.codex;
    if (!codex || (await this.givenUp())) return false;
    if (
      await this.codexStore(async () => {
        const before = await this.stamp();
        this.keepOver(before, await codexRenew(codex.path, codex.env, codex.timeoutMs, () => this.stamp()));
      })
        .then(served)
        .catch(() => false)
    ) {
      this.failures = 0;
      return true;
    }
    if (++this.failures >= RENEWAL_ATTEMPTS) {
      // Stamped after the attempt: what the renewal itself wrote to the login is no fresh sign-in.
      this.gaveUp.set("codex", await this.stamp());
      console.error("dispand-runner: the Codex subscription can't renew: sign in again with `dispand-runner sign-in codex`");
    }
    return false;
  }

  /**
   * The runner's own renewal rewrote the login file: the kept identity moves to its new stamp when
   * the renewal read the same one, and the file was the kept one's when the renewal started. Any
   * other write (a person's `sign-in`, or one that raced the renewal) leaves it on the old stamp,
   * where the next status no longer finds it. A sign-in to the same account that completes during the
   * renewal, or after it, still drops it: it moves the sign-in mark in the stamp (`markCodexSignIn`).
   */
  private keepOver(before: string, renewed: { stamp: string; identity: string } | undefined): void {
    const last = this.lastCodex;
    // The sign-in mark, which no renewal writes, the same before and after it: a sign-in that completed meanwhile drops it.
    const mark = (stamp: string) => stamp.split("|")[1];
    if (last && renewed && last.stamp === before && mark(before) === mark(renewed.stamp) && last.identity === renewed.identity)
      this.lastCodex = { stamp: renewed.stamp, identity: last.identity };
  }

  /**
   * Confirms Dispand's enrollment `challenge` with the identity signed in now, through `send` (the
   * runner's connection), and answers with what the person reads. The challenge is never kept.
   */
  async enroll(
    harness: string,
    challenge: string,
    send: (msg: Enroll) => boolean,
    timeoutMs = 30_000,
  ): Promise<{ ok: boolean; message: string; spent?: boolean }> {
    if (harness !== "codex" && harness !== "claude-code") return { ok: false, message: "only Codex and Claude Code subscriptions can be enrolled" };
    const which: Harness = harness;
    const name = NAMES[which];
    const status = (await this.status(true)).find((s) => s.harness === harness);
    if (!status) return { ok: false, message: `${name} isn't signed in to a subscription here: run \`dispand-runner sign-in ${harness}\` first` };
    if (status.signInNeeded) return { ok: false, message: `this ${name} sign-in can no longer serve: run \`dispand-runner sign-in ${harness}\` again first` };
    const askId = randomUUID();
    const parsed = RunnerToServer.safeParse({ type: "subscription.enroll", askId, harness, identity: status.identity, challenge });
    if (!parsed.success) return { ok: false, message: "that isn't an enrollment challenge from Dispand", spent: true };
    return new Promise((resolve) => {
      const done = (answer: { ok: boolean; message: string; spent?: boolean }) => {
        clearTimeout(timer);
        this.asks.delete(askId);
        resolve(answer);
      };
      const timer = setTimeout(() => done({ ok: false, message: "Dispand didn't answer: try again" }), timeoutMs);
      // Printed in the person's terminal: no control character from the server reaches it.
      const plain = (s: string) => s.replace(/\p{Cc}/gu, "");
      this.asks.set(askId, (reply) => {
        if (reply.enrollmentId) {
          try {
            mkdirSync(subscriptionsDir(this.options.configDir), { recursive: true, mode: 0o700 });
            writeDurable(
              enrollmentPath(this.options.configDir, which),
              JSON.stringify({ enrollmentId: reply.enrollmentId, identity: status.identity } satisfies Enrollment),
            );
          } catch {
            return done({ ok: false, message: "Dispand bound the enrollment, but this runner couldn't record it: enroll again", spent: true });
          }
        }
        done(
          reply.enrollmentId
            ? { ok: true, message: `Enrolled: Dispand bound this ${name} subscription (enrollment ${plain(reply.enrollmentId)}).` }
            : { ok: false, message: `Dispand bound nothing: ${plain(reply.error ?? "no reason given")}`, spent: true },
        );
      });
      if (!send(parsed.data as Enroll)) done({ ok: false, message: "the runner isn't connected to Dispand: try again once it is" });
    });
  }

  /** Dispand's answer to an enrollment this supervisor sent; any other is ignored. */
  enrolled(reply: Enrolled): void {
    this.asks.get(reply.askId)?.(reply);
  }
}
