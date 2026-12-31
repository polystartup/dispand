import { approvePairing } from "@dispand/domain";
import { ownerContext, personContext } from "@dispand/domain/test-support";
import { PAIR_CONFIRM_PROTOCOL } from "@dispand/runner-protocol";
import { expect, test } from "vitest";
import { handleCollect, handlePair } from "./pair.ts";

const SECRET = "s".repeat(43);
const MACHINE = { name: "build-box", os: "linux 6.8.0", arch: "arm64", version: "1.2.3" };
const SERVER = "https://dispand.test";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const post = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { method: "POST", body, headers, duplex: "half" } as RequestInit);
const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  post(path, JSON.stringify(body), { "content-type": "application/json", ...headers });

test("a machine asks, a manager approves, and its secret is shown the approval, then collects the token and the server's runner image", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  const { code } = (await (await handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }), db, SERVER)).json()) as { code: string };
  const collect = { secret: SECRET, protocol: PAIR_CONFIRM_PROTOCOL };
  expect((await handleCollect(json("/runner/pair-collect", collect), db, COMMIT)).status).toBe(202);
  const { runnerId } = await approvePairing(db, ownerId, { code, name: "Build box", enroll: false }, { organizationId, workspaceId });
  const shown = await handleCollect(json("/runner/pair-collect", collect), db, COMMIT);
  expect(shown.status).toBe(200);
  expect(shown.headers.get("cache-control")).toBe("no-store");
  expect(await shown.json()).toEqual({
    status: "approved",
    runnerId,
    approver: { name: "Ada", email: "ada@example.com" },
    workspace: "Main workspace",
    unasked: true,
  });
  const paired = await handleCollect(json("/runner/pair-collect", { ...collect, answer: { runnerId, accept: true } }), db, COMMIT);
  expect(await paired.json()).toEqual({ runnerId, token: expect.any(String), image: "ghcr.io/polystartup/dispand-runner:sha-0123456" });
  expect((await handleCollect(json("/runner/pair-collect", collect), db, COMMIT)).status).toBe(401);
});

test("declined on the machine: the server says so, and the approval is gone", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  const { code } = (await (await handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }), db, SERVER)).json()) as { code: string };
  const { runnerId } = await approvePairing(db, ownerId, { code, name: "Build box", enroll: false }, { organizationId, workspaceId });
  const collect = { secret: SECRET, protocol: PAIR_CONFIRM_PROTOCOL };
  const declined = await handleCollect(json("/runner/pair-collect", { ...collect, answer: { runnerId, accept: false } }), db, COMMIT);
  expect(await declined.json()).toEqual({ status: "declined" });
  expect((await handleCollect(json("/runner/pair-collect", collect), db, COMMIT)).status).toBe(403);
});

test("a runner from before the confirmation is told to update when its approver no longer manages the workspace's runners", async () => {
  const owner = await ownerContext();
  await personContext(owner, "pat", "manager");
  const { code } = (await (await handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }), owner.db, SERVER)).json()) as { code: string };
  await approvePairing(owner.db, "pat", { code, name: "Pat's box", enroll: false }, { organizationId: owner.organizationId, workspaceId: owner.workspaceId });
  await owner.db.execute(`update workspace_members set role = 'member' where user_id = 'pat'`);
  const res = await handleCollect(json("/runner/pair-collect", { secret: SECRET }), owner.db, COMMIT);
  expect(res.status).toBe(426);
  expect(((await res.json()) as { error: string }).error).toContain("update the runner image");
});

test("a runner from before the confirmation, approved by a manager, collects the token and the server's runner image at once", async () => {
  const { db, ownerId, organizationId, workspaceId } = await ownerContext();
  const asked = await handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }, { "x-real-ip": "192.0.2.7" }), db, SERVER);
  expect(asked.status).toBe(201);
  const { code, url } = (await asked.json()) as { code: string; url: string };
  expect(url).toBe(`${SERVER}/pair?code=${code}`);
  expect((await handleCollect(json("/runner/pair-collect", { secret: SECRET }), db, COMMIT)).status).toBe(202);

  const { runnerId } = await approvePairing(db, ownerId, { code, name: "Build box", enroll: false }, { organizationId, workspaceId });
  const collected = await handleCollect(json("/runner/pair-collect", { secret: SECRET }), db, COMMIT);
  expect(collected.status).toBe(200);
  expect(collected.headers.get("cache-control")).toBe("no-store");
  expect(await collected.json()).toEqual({ runnerId, token: expect.any(String), image: "ghcr.io/polystartup/dispand-runner:sha-0123456" });
  // Once.
  expect((await handleCollect(json("/runner/pair-collect", { secret: SECRET }), db, COMMIT)).status).toBe(401);
});

test("an unknown secret is a 401, and the code is no secret: it collects nothing", async () => {
  const { db } = await ownerContext();
  const { code } = (await (await handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }), db, SERVER)).json()) as { code: string };
  expect((await handleCollect(json("/runner/pair-collect", { secret: "t".repeat(43) }), db, undefined)).status).toBe(401);
  expect((await handleCollect(json("/runner/pair-collect", { secret: code }), db, undefined)).status).toBe(400);
});

test("a runner from before browser approval is told to update, with a 426", async () => {
  const { db } = await ownerContext();
  const res = await handlePair(json("/runner/pair", { code: "ABCDEFGH" }), db, SERVER);
  expect(res.status).toBe(426);
  expect(((await res.json()) as { error: string }).error).toContain("update the runner image");
});

test("past the requests one address may have waiting, a sixth is a 429", async () => {
  const { db } = await ownerContext();
  const ask = (n: number) =>
    handlePair(json("/runner/pair", { secret: String(n).padStart(43, "s"), machine: MACHINE }, { "x-real-ip": "192.0.2.9" }), db, SERVER);
  for (let n = 0; n < 5; n++) expect((await ask(n)).status).toBe(201);
  const refused = await ask(5);
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: "Too many pending requests, try again later" });
});

test("a database error is not taken for a full queue: it propagates", async () => {
  const broken = new Error("db down");
  // A database whose every call fails.
  const db = new Proxy(
    {},
    {
      get: () => () => {
        throw broken;
      },
    },
  ) as Parameters<typeof handlePair>[1];
  await expect(handlePair(json("/runner/pair", { secret: SECRET, machine: MACHINE }), db, SERVER)).rejects.toBe(broken);
});

test("an 8 MiB chunked body is refused with 413 without being read whole", async () => {
  const { db } = await ownerContext();
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= 8 * 1024 * 1024) return controller.close();
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const res = await handlePair(post("/runner/pair", body), db, SERVER);
  expect(res.status).toBe(413);
  expect(pulled).toBeLessThanOrEqual(3 * chunk.byteLength); // a chunk or two, not 8 MiB
});

test("a body announced larger than the limit is refused unread", async () => {
  const { db } = await ownerContext();
  expect((await handleCollect(post("/runner/pair-collect", "{}", { "content-length": String(8 * 1024 * 1024) }), db, undefined)).status).toBe(413);
});

test("a bad body is a 400: not JSON, a machine field too long, or a secret of the wrong shape", async () => {
  const { db } = await ownerContext();
  expect((await handlePair(post("/runner/pair", "not json"), db, SERVER)).status).toBe(400);
  expect((await handlePair(json("/runner/pair", { secret: SECRET, machine: { ...MACHINE, name: "x".repeat(101) } }), db, SERVER)).status).toBe(400);
  expect((await handlePair(json("/runner/pair", { secret: "short", machine: MACHINE }), db, SERVER)).status).toBe(400);
  expect((await handlePair(json("/runner/pair", { secret: SECRET, machine: { ...MACHINE, name: "box\u0000" } }), db, SERVER)).status).toBe(400);
  expect((await handlePair(json("/runner/pair", { secret: SECRET, machine: { ...MACHINE, os: "linux \ud800" } }), db, SERVER)).status).toBe(400);
});
