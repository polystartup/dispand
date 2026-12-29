import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { FileStore } from "../data/file-store.ts";
import { pkt } from "./gateway.ts";
import { stagedAnswer, type StagedPush } from "./staged-serve.ts";

const ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Agent",
  GIT_AUTHOR_EMAIL: "agent@example.com",
  GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.com",
};

function git(cwd: string, args: string[], input?: string): Buffer {
  const r = spawnSync("git", args, { cwd, env: { ...ENV, HOME: cwd }, input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout;
}

afterEach(() => vi.unstubAllGlobals());

/** A host with `main`, a push of a new branch on it staged as `git/push.ts` keeps it, and the host's answer to the access probe. */
function setup(access = 200) {
  const root = mkdtempSync(join(tmpdir(), "staged-serve-"));
  onTestFinished(() => void spawnSync("/bin/rm", ["-rf", root]));
  const src = join(root, "src");
  git(root, ["init", "-q", "-b", "main", src]);
  writeFileSync(join(src, "README.md"), "hello\n");
  git(src, ["add", "."]);
  git(src, ["commit", "-qm", "first"]);
  git(root, ["clone", "-q", "--bare", src, join(root, "host.git")]);
  const main = git(src, ["rev-parse", "HEAD"]).toString().trim();
  writeFileSync(join(src, "README.md"), "hello from the agent\n");
  git(src, ["commit", "-qam", "second"]);
  const newSha = git(src, ["rev-parse", "HEAD"]).toString().trim();
  const pack = git(src, ["pack-objects", "--thin", "--stdout", "--revs", "-q"], `${newSha}\n^${main}\n`);
  // The access probe asks the host's HTTP address, which a file:// host has none of.
  vi.stubGlobal("fetch", async () => new Response("", { status: access }));
  const push = { id: "stg_1", runId: "run_1", branch: "dispand/hello", oldSha: null, base: main, newSha } as StagedPush;
  const files = { read: async () => new Uint8Array(pack) } as unknown as FileStore;
  const answer = (
    o: {
      endpoint?: "info/refs" | "git-upload-pack";
      body?: Uint8Array;
      stream?: ReadableStream<Uint8Array>;
      gzip?: boolean;
      signal?: AbortSignal;
      files?: FileStore;
    } = {},
  ) =>
    stagedAnswer(push, {
      endpoint: o.endpoint ?? "info/refs",
      remote: `file://${join(root, "host.git")}`,
      authorization: "Basic eA==",
      insecure: true,
      files: o.files ?? files,
      body: o.stream ?? (o.body ? new Blob([o.body as Uint8Array<ArrayBuffer>]).stream() : null),
      gzip: !!o.gzip,
      signal: o.signal ?? AbortSignal.timeout(60_000),
    });
  return { answer, newSha };
}

test("a staged push is served as the host would serve its branch: advertised at the staged commit, then its pack, gzip or not", async () => {
  const s = setup();
  const refs = await s.answer();
  expect(refs.status).toBe(200);
  const advertised = await refs.text();
  expect(advertised.startsWith(`${pkt("# service=git-upload-pack\n")}0000`)).toBe(true);
  expect(advertised).toContain(`${s.newSha} refs/heads/dispand/hello`);
  const want = Buffer.from(`${pkt(`want ${s.newSha}\n`)}0000${pkt("done\n")}`);
  for (const gzip of [false, true]) {
    const served = await s.answer({ endpoint: "git-upload-pack", body: gzip ? gzipSync(want) : want, gzip });
    expect(Buffer.from(await served.arrayBuffer()).includes("PACK")).toBe(true);
  }
});

test("a negotiation past its limit once inflated is cut, never read whole by git", async () => {
  const s = setup();
  // A valid negotiation, which git would answer with a pack: a want, then haves past 16 MiB, then done.
  const negotiation = (haves: number) => Buffer.from(`${pkt(`want ${s.newSha}\n`)}0000${pkt(`have ${"0".repeat(40)}\n`).repeat(haves)}${pkt("done\n")}`);
  const pack = async (body: Buffer) => {
    const served = await s.answer({ endpoint: "git-upload-pack", body: gzipSync(body), gzip: true });
    return Buffer.from(await served.arrayBuffer().catch(() => new ArrayBuffer(0))).includes("PACK");
  };
  expect(await pack(negotiation(1000))).toBe(true);
  expect(await pack(negotiation(360_000))).toBe(false);
});

test("what the host no longer lets the tool read, a pack that is gone, a busy install or an ended request serve nothing", async () => {
  // Refused before git reads it, the request's body is given up, not left held.
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) });
  expect((await setup(403).answer({ endpoint: "git-upload-pack", stream })).status).toBe(403);
  expect(cancelled).toBe(true);
  const s = setup();
  expect((await s.answer({ files: { read: async () => null } as unknown as FileStore })).status).toBe(502);
  // Two at once, the install's: a third is busy, until one ends.
  let release!: () => void;
  const held = new Promise<null>((r) => (release = () => r(null)));
  const slow = { read: () => held } as unknown as FileStore;
  const both = [s.answer({ files: slow }), s.answer({ files: slow })];
  await new Promise((r) => setTimeout(r, 50));
  expect((await s.answer()).status).toBe(503);
  release();
  expect((await Promise.all(both)).map((r) => r.status)).toEqual([502, 502]);
  expect((await s.answer({ signal: AbortSignal.abort() })).status).toBe(499);
  // A pack read that outlasts its request is given up: the request is answered at once, but the read keeps its slot
  // until it settles, so given-up reads never pile up past the install's two.
  let settle!: () => void;
  const settled = new Promise<null>((r) => (settle = () => r(null)));
  let started = 0;
  const stalls = { read: () => (started++, settled) } as unknown as FileStore;
  const stops = [new AbortController(), new AbortController()];
  const stalled = stops.map((c) => s.answer({ files: stalls, signal: c.signal }));
  await vi.waitFor(() => expect(started).toBe(2));
  for (const c of stops) c.abort();
  expect((await Promise.all(stalled)).map((r) => r.status)).toEqual([499, 499]);
  expect((await s.answer()).status).toBe(503);
  settle();
  await new Promise((r) => setTimeout(r, 50));
  expect((await s.answer()).status).toBe(200);
  // A pack that can't be read builds nothing; a read that fails fails the answer.
  expect((await s.answer({ files: { read: async () => new Uint8Array([1, 2, 3]) } as unknown as FileStore })).status).toBe(502);
  const broken = { read: () => Promise.reject(new Error("store down")) } as unknown as FileStore;
  await expect(s.answer({ files: broken })).rejects.toThrow("store down");
  expect((await s.answer()).status).toBe(200);
});
