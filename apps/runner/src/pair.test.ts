import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { PAIR_CONFIRM_PROTOCOL } from "@dispand/runner-protocol";
import { decide, ENROLLMENT_CHALLENGE, keptConfig, PairStop, pairCommand, requestAndCollect, SERVER_IMAGE } from "./pair.ts";

const machine = { name: "box", os: "linux 6", arch: "x64", version: "1.0.0" };
const closers: (() => void)[] = [];
/** The collect's answer once a manager approved `runnerId`: who, where, and whether it may be saved unasked. */
const approval = (runnerId: string, unasked = true, name = "Pat") => ({
  status: 200,
  body: { status: "approved", runnerId, approver: { name, email: "pat@example.com" }, workspace: "Main", unasked },
});
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A Dispand that answers `/runner/pair` with `asked`, then each collect with the next of `collects`. */
async function dispand(asked: { status: number; body?: unknown }, collects: { status: number; body?: unknown }[]) {
  const bodies: Record<string, unknown[]> = {};
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    (bodies[req.url!] ??= []).push(JSON.parse(body));
    const answer = req.url === "/runner/pair" ? asked : (collects.shift() ?? { status: 500 });
    res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => server.close());
  return { bodies, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function run(server: string, own?: string, more: { ask?: (q: string) => Promise<string | null>; expected?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  const lines: string[] = [];
  const pairing = {
    committed: [] as string[][],
    aborted: 0,
    commit: (t: string, r: string) => void pairing.committed.push([t, r]),
    abort: () => void pairing.aborted++,
  };
  const done = requestAndCollect({ server, dir, pairing, machine, ownImage: async () => own, log: (l) => lines.push(l), every: 1, ...more });
  return { dir, lines, pairing, done };
}

test("a request waits, then the approval commits the token, keeps the image and the challenge, and names another image", async () => {
  const image = "ghcr.io/polystartup/dispand-runner:sha-abcdef1";
  const { bodies, url } = await dispand({ status: 200, body: { code: "ABCD-EFGH", url: "https://elsewhere.test/pair" } }, [
    { status: 202 },
    approval("r1"),
    { status: 200, body: { runnerId: "r1", token: "tok", image, enrollmentChallenge: "chal" } },
  ]);
  const t = run(url, "ghcr.io/polystartup/dispand-runner:latest");
  await t.done;
  // The link is built from the server given, never from the answer's `url`.
  expect(t.lines[0]).toContain(`open ${url}/pair?code=ABCD-EFGH`);
  expect(t.lines.join("\n")).not.toContain("elsewhere.test");
  expect(t.pairing.committed).toEqual([["tok", "r1"]]);
  expect(t.pairing.aborted).toBe(0);
  expect(readFileSync(join(t.dir, SERVER_IMAGE), "utf8")).toBe(`${image}\n`);
  expect(readFileSync(join(t.dir, ENROLLMENT_CHALLENGE), "utf8")).toBe("chal");
  expect(t.lines.some((l) => l.includes("this container runs ghcr.io/polystartup/dispand-runner:latest"))).toBe(true);
  // The secret goes with the request and each collect, the same each time; the machine with the request only;
  // the answer, for that approval, with the last.
  const [ask] = bodies["/runner/pair"] as { secret: string; machine: unknown }[];
  expect(ask!.machine).toEqual(machine);
  expect(ask!.secret).toMatch(/^[\w-]{43}$/);
  const collect = { secret: ask!.secret, protocol: PAIR_CONFIRM_PROTOCOL };
  expect(bodies["/runner/pair-collect"]).toEqual([collect, collect, { ...collect, answer: { runnerId: "r1", accept: true } }]);
  expect(t.lines).toContain("Approved by: Pat\nEmail: pat@example.com\nWorkspace: Main");
});

test("an image from anywhere else is neither kept nor named", async () => {
  const { url } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [
    approval("r1"),
    { status: 200, body: { runnerId: "r1", token: "tok", image: "evil.test/runner:latest\nforged line" } },
  ]);
  const t = run(url, "ghcr.io/polystartup/dispand-runner:latest");
  await t.done;
  expect(existsSync(join(t.dir, SERVER_IMAGE))).toBe(false);
  expect(existsSync(join(t.dir, ENROLLMENT_CHALLENGE))).toBe(false);
  expect(t.lines.join("\n")).not.toContain("evil.test");
});

test.each([
  ["refused", { status: 200, body: { code: "ABCD-EFGH" } }, [{ status: 403 }], "the pairing was refused in Dispand"],
  ["expired", { status: 200, body: { code: "ABCD-EFGH" } }, [{ status: 401 }], "the pairing request expired: run the pair command again"],
  ["failed collect", { status: 200, body: { code: "ABCD-EFGH" } }, [{ status: 500 }], "pairing failed: HTTP 500"],
  ["older runner", { status: 426 }, [], "this Dispand is newer than this runner: update the runner image, then pair again"],
  ["failed request", { status: 503 }, [], "pairing failed: HTTP 503"],
  ["no code", { status: 200, body: { code: "abc\nforged line" } }, [], "pairing failed: the server sent no pairing code"],
  ["no approval", { status: 200, body: { code: "ABCD-EFGH" } }, [{ status: 200, body: {} }], "pairing failed: the server sent no approval to confirm"],
  [
    "older Dispand",
    { status: 200, body: { code: "ABCD-EFGH" } },
    [{ status: 200, body: { runnerId: "r1", token: "tok", image: "" } }],
    "this Dispand can't show who approved the pairing: pair with the runner image its Runners page names",
  ],
  [
    "answer expired",
    { status: 200, body: { code: "ABCD-EFGH" } },
    [approval("r1"), { status: 401 }],
    "the pairing request expired: run the pair command again",
  ],
])("%s: stops with what to say, aborted, nothing committed", async (_, asked, collects, message) => {
  const { url } = await dispand(asked, collects);
  const t = run(url);
  await expect(t.done).rejects.toEqual(new PairStop(message));
  expect(t.pairing.aborted).toBeGreaterThan(0);
  expect(t.pairing.committed).toEqual([]);
  expect(t.lines.join("\n")).not.toContain("forged");
});

test("an unreachable server stops with its address", async () => {
  const { url } = await dispand({ status: 200 }, []);
  closers.splice(0).forEach((close) => close());
  const t = run(url);
  await expect(t.done).rejects.toThrow(`can't reach ${url}`);
  expect(t.pairing.aborted).toBe(1);
});

test("a re-pair keeps what the owner set by hand; a first pairing keeps nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  expect(keptConfig(dir)).toEqual({ allowBypass: false });
  const root = mkdtempSync(join(tmpdir(), "root-"));
  const modelKeys = { anthropic: "sk-ant-x" };
  const workerLimits = { memory: "2g", cpus: 1 };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ server: "https://d.test", token: "t", runnerId: "r", roots: [root], allowBypass: true, modelKeys, workerLimits }),
  );
  expect(keptConfig(dir)).toEqual({ allowBypass: true, modelKeys, workerLimits });
});

test("pair: the command pairs into the config dir, keeping what the owner set by hand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  const root = mkdtempSync(join(tmpdir(), "root-"));
  const { url, bodies } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [
    approval("runner_1"),
    { status: 200, body: { runnerId: "runner_1", token: "tok", image: "ghcr.io/polystartup/dispand-runner:latest" } },
  ]);
  const lines: string[] = [];
  await pairCommand(["--config", dir, "--server", url, "--root", root], {
    usage: "usage",
    ownImage: async () => undefined,
    log: (l) => lines.push(l),
    every: 1,
  });
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  // No `keepRunsDays`: the cleanup of run folders is off until the owner sets it.
  expect(config).toEqual({ server: url, token: "tok", runnerId: "runner_1", roots: [root], allowBypass: false });
  expect((bodies["/runner/pair"] as { machine: { version: string } }[])[0]!.machine.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(lines.at(-1)).toContain("Paired as runner runner_1");
});

test.each([
  ["no keepRunsDays", {}],
  ["keepRunsDays 0", { keepRunsDays: 0 }],
  ["keepRunsDays 30", { keepRunsDays: 30 }],
])("pair again on a machine whose config has %s: its keys stay as they are", async (_, own) => {
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  const root = mkdtempSync(join(tmpdir(), "root-"));
  const { url } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [
    approval("runner_2"),
    { status: 200, body: { runnerId: "runner_2", token: "new", image: "" } },
  ]);
  const before = { server: url, roots: [root], allowBypass: true, ...own };
  writeFileSync(join(dir, "config.json"), JSON.stringify({ ...before, token: "old", runnerId: "runner_1" }));
  await pairCommand(["--config", dir, "--server", url, "--root", root], { usage: "", ownImage: async () => undefined, log: () => {}, every: 1 });
  expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toEqual({ ...before, token: "new", runnerId: "runner_2" });
});

test("pair again over a config the runner can't use doesn't turn cleanup on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  const root = mkdtempSync(join(tmpdir(), "root-"));
  const { url } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [
    approval("runner_2"),
    { status: 200, body: { runnerId: "runner_2", token: "new", image: "" } },
  ]);
  writeFileSync(join(dir, "config.json"), "{");
  await pairCommand(["--config", dir, "--server", url, "--root", root], { usage: "", ownImage: async () => undefined, log: () => {}, every: 1 });
  expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).not.toHaveProperty("keepRunsDays");
});

test("pair: missing arguments or a bad server stop before asking anything", async () => {
  const usage = { usage: "usage", ownImage: async () => undefined, log: () => {} };
  await expect(pairCommand(["--server", "https://d.test"], usage)).rejects.toEqual(new PairStop("usage"));
  await expect(pairCommand(["--root", "/tmp"], usage)).rejects.toEqual(new PairStop("usage"));
  const dir = mkdtempSync(join(tmpdir(), "pair-"));
  await expect(pairCommand(["--config", dir, "--server", "ftp://d.test", "--root", dir], usage)).rejects.toBeInstanceOf(PairStop);
});

test("declined on the machine: the server is told, for that approval, and nothing is committed", async () => {
  const { url, bodies } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [approval("r1"), { status: 200, body: { status: "declined" } }]);
  const t = run(url, undefined, { ask: async () => "n" });
  await expect(t.done).rejects.toEqual(new PairStop("the pairing was declined on this machine: run the pair command again to pair it"));
  expect((bodies["/runner/pair-collect"] as { answer?: unknown }[]).at(-1)!.answer).toEqual({ runnerId: "r1", accept: false });
  expect(t.pairing.committed).toEqual([]);
  expect(t.pairing.aborted).toBeGreaterThan(0);
});

test("what the server names is shown without control or direction characters", async () => {
  const { url } = await dispand({ status: 200, body: { code: "ABCD-EFGH" } }, [
    approval("r1", true, "Pat\u001b[2J\nforged\u202e\u2066"),
    { status: 200, body: { status: "declined" } },
  ]);
  const t = run(url, undefined, { ask: async () => null });
  await expect(t.done).rejects.toBeInstanceOf(PairStop);
  expect(t.lines).toContain("Approved by: Pat[2Jforged\nEmail: pat@example.com\nWorkspace: Main");
});

test.each([
  ["the expected approver", { expected: " PAT@example.com " }, true, true],
  ["another approver than the expected one, even one who may manage runners", { expected: "sam@example.com" }, true, false],
  ["the expected approver decides alone, nobody is asked", { expected: "pat@example.com", ask: async (): Promise<string | null> => "n" }, false, true],
  ["the operator says yes", { ask: async (): Promise<string | null> => "Yes" }, false, true],
  ["the operator says anything else", { ask: async (): Promise<string | null> => "sure" }, true, false],
  ["the operator's stdin ends", { ask: async (): Promise<string | null> => null }, true, false],
  ["nobody to ask, an approver who may manage runners", {}, true, true],
  ["nobody to ask, any other approver", {}, false, false],
])("decide: %s", async (_, o: { expected?: string; ask?: () => Promise<string | null> }, unasked, saved) => {
  const lines: string[] = [];
  const answer = await decide(
    { runnerId: "r1", approver: { name: "Pat", email: "pat@example.com" }, workspace: "Main", unasked },
    { ...o, log: (l) => lines.push(l) },
  );
  expect(answer).toBe(saved);
  expect(lines[0]).toBe("Approved by: Pat\nEmail: pat@example.com\nWorkspace: Main");
});
