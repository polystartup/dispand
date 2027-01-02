import { ownersAloneAt } from "../access/kinds.ts";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { ORPCError } from "@orpc/server";
import { and, count, eq, gt, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { recordAudit } from "../audit/record.ts";
import { message } from "../messages/index.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { harnesses, RUNNER_ACCESS, runnerPairRequests, runners, subscriptionChallenges, user, workspaces } from "../db/schema.ts";
import { can } from "../workspace/permissions.ts";
import { managesOrMember, requireAdder, requireManager } from "../workspace/people.ts";
import { newId } from "../ids.ts";
import { emitLog, meter } from "../telemetry/index.ts";
import { endRunnerSubscriptions } from "./subscriptions.ts";

// Pairing, approved in the browser: the machine asks with its own secret and gets a short code; a
// manager who finds the request by that code approves it into their workspace; the machine then
// collects its token with the secret alone. The code is not a secret: it only finds the request. Anyone who works in the
// workspace may pair a Private runner, which serves only their own work; a Workspace one takes Manage runners.

type RunnerScope = { organizationId: string; workspaceId: string };
export type RunnerAccess = (typeof RUNNER_ACCESS)[number];
export type Machine = { name: string; os: string; arch: string; version: string };

/** A request lives 10 minutes; an approval gives the machine 10 more to collect. */
const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Pending requests from one address (`addressKey`): past it, new ones wait (the start is public). */
const MAX_PENDING_PER_ADDRESS = 5;
// No 0/O, 1/I/L: the code may be read aloud or typed.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const counts = meter("runners");
const outcome = (result: string) => {
  counts.counter("dispand.runner.pairings").add(1, { "dispand.result": result });
  emitLog("runners", "info", "runner pairing", { "dispand.result": result });
};

/** Unknown, used or expired request: the endpoints answer the same for all three. */
export class PairingRefused extends Error {
  override name = "PairingRefused";
}

const sha256 = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** The code as typed (any case, with or without its dash or spaces), as stored. */
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** The code as shown: two groups of four. */
const shownCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/**
 * What requests from one client share a limit by: the IPv4 address (an IPv4-mapped IPv6 one too), or
 * the IPv6 /64, which one connection is commonly given whole. Anything else, as is.
 */
export function addressKey(address: string): string {
  const ip = address.split("%")[0]!;
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return address;
  // The URL parser writes it canonically: lowercase hex groups, the longest run of zeros as `::`.
  const [head = "", tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const split = (part = "") => (part ? part.split(":") : []);
  const groups = tail === undefined ? split(head) : [...split(head), ...split(tail)];
  if (tail !== undefined) groups.splice(split(head).length, 0, ...new Array<string>(8 - groups.length).fill("0"));
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    const [hi, lo] = [Number.parseInt(groups[6]!, 16), Number.parseInt(groups[7]!, 16)];
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * A machine asks to be paired, holding `secret` (it never shows it). Returns the short code a manager
 * approves it by. Public: runs in an empty scope (the table is install-wide; SYSTEM only reads), in no
 * workspace. Throws `PairingRefused` when too many requests from `address` (`addressKey`) are pending.
 */
export async function requestPairing(db: Db, secret: string, machine: Machine, address: string | null) {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS);
  const key = address === null ? null : addressKey(address);
  await inScope({}, async () => {
    // Expired requests go first, whoever asks: nothing else would clear them.
    await db.delete(runnerPairRequests).where(lt(runnerPairRequests.expiresAt, now));
    await db.transaction(async (tx) => {
      // By address only when the proxy gave one (`X-Real-IP`): without it, every request would share one.
      if (key !== null) {
        // Counted and written under one lock per address: requests at once can't all pass the count. Not
        // waited for: a request that finds it held is refused, so a burst never holds connections waiting.
        const lockKey = `dispand:pairing:${key}`;
        const result = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${lockKey})) as "held"`);
        if (!(result as unknown as { rows: { held: boolean }[] }).rows[0]?.held) {
          outcome("busy");
          throw new PairingRefused();
        }
        // Pending: neither approved nor refused (a refused request frees its place at once).
        const [fromHere] = await tx
          .select({ n: count() })
          .from(runnerPairRequests)
          .where(and(isNull(runnerPairRequests.workspaceId), isNull(runnerPairRequests.refusedAt), eq(runnerPairRequests.addressKey, key)));
        if ((fromHere?.n ?? 0) >= MAX_PENDING_PER_ADDRESS) {
          outcome("busy");
          throw new PairingRefused();
        }
      }
      await tx
        .insert(runnerPairRequests)
        .values({ id: newId("pair"), codeHash: sha256(code), secretHash: sha256(secret), machine, address, addressKey: key, expiresAt });
    });
  });
  outcome("requested");
  return { code: shownCode(code), expiresAt };
}

/** The pending request a code finds, or one `actorId` approved here, for the approval page, or NOT_FOUND. */
export async function findPairing(db: Db, actorId: string, code: string, scope: RunnerScope) {
  const [found] = await db
    .select({
      machine: runnerPairRequests.machine,
      address: runnerPairRequests.address,
      createdAt: runnerPairRequests.createdAt,
      runnerId: runnerPairRequests.runnerId,
    })
    .from(runnerPairRequests)
    .where(
      and(
        eq(runnerPairRequests.codeHash, sha256(normalizeCode(code))),
        isNull(runnerPairRequests.refusedAt),
        gt(runnerPairRequests.expiresAt, new Date()),
        // Approved, its machine and runner are its approver's to see: a Private runner is theirs alone.
        or(isNull(runnerPairRequests.workspaceId), and(eq(runnerPairRequests.workspaceId, scope.workspaceId), eq(runnerPairRequests.approvedBy, actorId))),
      ),
    );
  if (!found) throw new ORPCError("NOT_FOUND", message("runners.pairingNotFound"));
  return found;
}

/**
 * Someone approves the pending request `code` finds: a runner named `name` joins their workspace, Private to them or
 * shared with the workspace (`access`, Workspace when not given), as `requireAdder` lets them (checked again in the
 * transaction that writes), and the machine has 10 minutes to collect it. `enroll`: the collect also hands the machine
 * an enrollment challenge of the approver's.
 */
export async function approvePairing(
  db: Db,
  actorId: string,
  input: { code: string; name: string; enroll: boolean; access?: RunnerAccess | undefined },
  scope: RunnerScope,
) {
  const runnerId = newId("runner");
  const now = new Date();
  const access = input.access ?? "workspace";
  await db.transaction(async (tx) => {
    const workspaceId = (await requireAdder(tx, actorId, scope, "runners", access)).id;
    await tx.insert(runners).values({ id: runnerId, ownerId: actorId, workspaceId, name: input.name, access });
    // Approved in the statement that checks it is pending: two approvals at once, one wins.
    const [approved] = await tx
      .update(runnerPairRequests)
      .set({ workspaceId, runnerId, approvedBy: actorId, enroll: input.enroll, expiresAt: new Date(now.getTime() + PAIRING_TTL_MS) })
      .where(
        and(
          eq(runnerPairRequests.codeHash, sha256(normalizeCode(input.code))),
          isNull(runnerPairRequests.workspaceId),
          isNull(runnerPairRequests.refusedAt),
          gt(runnerPairRequests.expiresAt, now),
        ),
      )
      .returning({ id: runnerPairRequests.id });
    if (!approved) throw new ORPCError("NOT_FOUND", message("runners.pairingNotFound"));
    await recordAudit(tx, {
      workspaceId,
      ownerId: actorId,
      actor: { type: "user", userId: actorId },
      action: "workspace.runnerRegistered",
      resource: { type: "workspace", id: workspaceId },
      details: { runnerId, access },
    });
  });
  outcome("approved");
  return { runnerId };
}

/** Anyone who could approve it refuses the pending request `code` finds: the machine's collect then says so. */
export async function refusePairing(db: Db, actorId: string, code: string, scope: RunnerScope) {
  await db.transaction(async (tx) => {
    const workspaceId = (await requireManager(tx, actorId, scope, "runners")).id;
    const [refused] = await tx
      .update(runnerPairRequests)
      .set({ refusedAt: new Date() })
      .where(
        and(
          eq(runnerPairRequests.codeHash, sha256(normalizeCode(code))),
          isNull(runnerPairRequests.workspaceId),
          isNull(runnerPairRequests.refusedAt),
          gt(runnerPairRequests.expiresAt, new Date()),
        ),
      )
      .returning({ id: runnerPairRequests.id });
    if (!refused) throw new ORPCError("NOT_FOUND", message("runners.pairingNotFound"));
    await recordAudit(tx, {
      workspaceId,
      ownerId: actorId,
      actor: { type: "user", userId: actorId },
      action: "workspace.runnerPairingRefused",
      resource: { type: "workspace", id: workspaceId },
      details: {},
    });
  });
  outcome("refused");
}

export type Collected =
  | { status: "pending" }
  | { status: "refused" }
  | { status: "approved"; runnerId: string; approver: { name: string; email: string }; workspace: string; unasked: boolean }
  | { status: "declined" }
  | { status: "paired"; runnerId: string; token: string; enrollmentChallenge?: string };

/**
 * The machine collects its request with its secret: pending, refused, or approved, with who approved it,
 * in which workspace, and whether its runner may be saved unasked (the approver may manage the
 * workspace's runners). Its operator answers for that one approval (`answer.runnerId`): accepted, it is
 * paired, once, with the runner's long-lived token (minted now, never stored but as its hash) and, if the
 * approver asked, an enrollment challenge of theirs (valid 10 minutes from now); declined, the approval
 * is undone and its runner removed. Throws `PairingRefused` for an unknown, expired or already
 * collected request, or an answer for another approval.
 */
export async function collectPairing(db: Db, secret: string, answer?: { runnerId: string; accept: boolean }): Promise<Collected> {
  const secretHash = sha256(secret);
  const now = new Date();
  // The secret is all there is: its request, and its workspace once approved, are read under SYSTEM (ids and times only).
  const [found] = await inScope(SYSTEM, () =>
    db
      .select({
        workspaceId: runnerPairRequests.workspaceId,
        organizationId: workspaces.organizationId,
        runnerId: runnerPairRequests.runnerId,
        revokedAt: runners.revokedAt,
        refusedAt: runnerPairRequests.refusedAt,
        collectedAt: runnerPairRequests.collectedAt,
        expiresAt: runnerPairRequests.expiresAt,
      })
      .from(runnerPairRequests)
      .leftJoin(workspaces, eq(workspaces.id, runnerPairRequests.workspaceId))
      .leftJoin(runners, eq(runners.id, runnerPairRequests.runnerId))
      .where(eq(runnerPairRequests.secretHash, secretHash)),
  );
  // A decline still undoes an approval its operator answered too late: else its runner would stay, never collected.
  if (!found || found.collectedAt || (found.expiresAt <= now && answer?.accept !== false)) throw new PairingRefused();
  if (found.refusedAt) return { status: "refused" };
  if (!found.workspaceId || !found.organizationId) return { status: "pending" };
  if (!found.runnerId || found.revokedAt) throw new PairingRefused();
  const scope = { organizationId: found.organizationId, workspaceId: found.workspaceId };
  const { workspaceId } = found;
  // Who approved it, and the workspace's name: read in that workspace's scope.
  const [approval] = await inScope(scope, () =>
    db
      .select({ approvedBy: runnerPairRequests.approvedBy, name: user.name, email: user.email, workspace: workspaces.name })
      .from(runnerPairRequests)
      .innerJoin(workspaces, eq(workspaces.id, runnerPairRequests.workspaceId))
      .innerJoin(user, eq(user.id, runnerPairRequests.approvedBy))
      .where(eq(runnerPairRequests.secretHash, secretHash)),
  );
  // An approver since removed, who would be shown: the approval can't be confirmed.
  if (!approval?.approvedBy) throw new PairingRefused();
  const { approvedBy } = approval;
  if (!answer) {
    const unasked = await inScope(scope, () => can(db, workspaceId, approvedBy, "runners"));
    outcome("shown");
    return { status: "approved", runnerId: found.runnerId, approver: { name: approval.name, email: approval.email }, workspace: approval.workspace, unasked };
  }
  if (answer.runnerId !== found.runnerId) throw new PairingRefused();
  if (!answer.accept) {
    const declined = { runnerId: answer.runnerId, workspaceId, approvedBy };
    await inScope(scope, () => declinePairing(db, secretHash, declined, now));
    outcome("declined");
    return { status: "declined" };
  }
  const token = randomBytes(32).toString("base64url");
  const result = await inScope(scope, () =>
    db.transaction(async (tx) => {
      const [request] = await tx
        .select({ runnerId: runnerPairRequests.runnerId })
        .from(runnerPairRequests)
        .where(eq(runnerPairRequests.secretHash, secretHash));
      if (request?.runnerId !== answer.runnerId) throw new PairingRefused();
      // Lock order, shared with `revokeRunner`: the runner row first, then its request. A revoke
      // that ran first leaves no live runner, so its approval can't be collected.
      const [runner] = await tx
        .select({ id: runners.id })
        .from(runners)
        .where(and(eq(runners.id, request.runnerId), isNull(runners.revokedAt)))
        .for("update");
      if (!runner) throw new PairingRefused();
      // Collected in the statement that checks it, so a second collect finds it used.
      const [collected] = await tx
        .update(runnerPairRequests)
        .set({ collectedAt: now })
        .where(and(eq(runnerPairRequests.secretHash, secretHash), isNull(runnerPairRequests.collectedAt), gt(runnerPairRequests.expiresAt, now)))
        .returning({ approvedBy: runnerPairRequests.approvedBy, enroll: runnerPairRequests.enroll });
      if (!collected) throw new PairingRefused();
      await tx
        .update(runners)
        .set({ tokenHash: sha256(token) })
        .where(eq(runners.id, runner.id));
      if (!collected.enroll || !collected.approvedBy) return { runnerId: runner.id };
      // The approver's challenge, as `startEnrollment` makes one: confirmed on the runner after its sign-in.
      const challenge = randomBytes(32).toString("base64url");
      await tx.insert(subscriptionChallenges).values({
        id: newId("chal"),
        workspaceId: scope.workspaceId,
        runnerId: runner.id,
        userId: collected.approvedBy,
        codeHash: sha256(challenge),
        expiresAt: new Date(now.getTime() + PAIRING_TTL_MS),
      });
      return { runnerId: runner.id, enrollmentChallenge: challenge };
    }),
  );
  outcome("collected");
  return { status: "paired", token, ...result };
}

/**
 * The operator declined the approval: its runner, never collected, is revoked (so it is listed nowhere),
 * and the request refused, so nothing can collect it again. Audited as Dispand's, on the machine's word:
 * not the approver's doing.
 */
async function declinePairing(db: Db, secretHash: string, o: { runnerId: string; workspaceId: string; approvedBy: string }, now: Date) {
  const { runnerId } = o;
  await db.transaction(async (tx) => {
    // Lock order, shared with `revokeRunner`: the runner row first, then its request.
    const [runner] = await tx
      .update(runners)
      .set({ revokedAt: now, tokenHash: null })
      .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt), isNull(runners.tokenHash)))
      .returning({ id: runners.id });
    if (!runner) throw new PairingRefused();
    const [declined] = await tx
      .update(runnerPairRequests)
      .set({ refusedAt: now })
      .where(and(eq(runnerPairRequests.secretHash, secretHash), eq(runnerPairRequests.runnerId, runnerId), isNull(runnerPairRequests.collectedAt)))
      .returning({ id: runnerPairRequests.id });
    if (!declined) throw new PairingRefused();
    await recordAudit(tx, {
      workspaceId: o.workspaceId,
      ownerId: o.approvedBy,
      actor: { type: "scheduler" },
      action: "workspace.runnerPairingDeclined",
      resource: { type: "workspace", id: o.workspaceId },
      details: { runnerId },
    });
  });
}

/**
 * The live runner a token belongs to, with the scope of its workspace, or null (unknown or
 * revoked). The lookup runs under SYSTEM: the token is all there is. What the runner then does runs in `scope`.
 */
export async function findRunnerByToken(db: Db, token: string) {
  const hash = sha256(token);
  const [runner] = await inScope(SYSTEM, () =>
    db
      .select({
        id: runners.id,
        ownerId: runners.ownerId,
        workspaceId: workspaces.id,
        organizationId: workspaces.organizationId,
        tokenHash: runners.tokenHash,
        lastSeq: runners.lastSeq,
        heldAt: workspaces.heldAt,
      })
      .from(runners)
      .innerJoin(workspaces, eq(workspaces.id, runners.workspaceId))
      .where(and(eq(runners.tokenHash, hash), isNull(runners.revokedAt))),
  );
  if (!runner?.tokenHash || !timingSafeEqual(Buffer.from(runner.tokenHash, "hex"), Buffer.from(hash, "hex"))) return null;
  const { id, ownerId, workspaceId, organizationId, lastSeq, tokenHash, heldAt } = runner;
  return { id, ownerId, workspaceId, lastSeq, tokenHash, held: heldAt !== null, scope: { organizationId, workspaceId } };
}

/**
 * The runners of the workspace `actorId` may change, read now: all of them for who manages runners, else their own Private
 * ones. Throws for anyone who can't work in the workspace.
 */
export async function managedRunners(db: Db | Tx, actorId: string, scope: RunnerScope): Promise<SQL> {
  const ofWorkspace = eq(runners.workspaceId, scope.workspaceId);
  if (await managesOrMember(db, actorId, scope, "runners")) return ofWorkspace;
  return and(ofWorkspace, ownersAloneAt(runners.access), eq(runners.ownerId, actorId))!;
}

/**
 * Revokes a runner of the workspace, whoever registered it, for its manager, or its owner when it is Private (re-checked here): its
 * token stops working, and an approval not yet collected can't be. Returns false if not found. One a harness uses is refused,
 * but when it is `gone`: its harnesses stay on it, to move to another runner (`runners.move`).
 */
export async function revokeRunner(db: Db, ownerId: string, runnerId: string, scope: RunnerScope, gone = false): Promise<boolean> {
  const now = new Date();
  return db.transaction(async (tx) => {
    const target = await managedRunners(tx, ownerId, scope);
    // Lock order, shared with `collectPairing`: the runner row first (this update).
    const [runner] = await tx
      .update(runners)
      .set({ revokedAt: now, tokenHash: null })
      .where(and(eq(runners.id, runnerId), target, isNull(runners.revokedAt)))
      .returning({ id: runners.id });
    if (!runner) return false;
    const [used] = await tx.select({ id: harnesses.id }).from(harnesses).where(eq(harnesses.runnerId, runnerId)).limit(1);
    if (used && !gone) throw new ORPCError("CONFLICT", message("runners.usedByHarness"));
    await endRunnerSubscriptions(tx, runnerId, ownerId);
    await recordAudit(tx, {
      workspaceId: scope.workspaceId,
      ownerId,
      actor: { type: "user", userId: ownerId },
      action: "workspace.runnerRevoked",
      resource: { type: "workspace", id: scope.workspaceId },
      details: { runnerId },
    });
    return true;
  });
}
