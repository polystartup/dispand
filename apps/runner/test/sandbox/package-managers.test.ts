// A session's package managers in its worker, whose /tmp is noexec: npx, and pnpm at the version a project's
// packageManager names, and Yarn, through the worker's proxy; npx and pnpm after its Job is narrowed to the registries too
// (Corepack fetches Yarn from its own hosts, which a narrowed Job doesn't reach). Nothing
// they download shows in the project's git. Real gVisor in CI (DISPAND_SANDBOX_RUNTIME=runsc, DISPAND_SANDBOX_IMAGE).
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { RunnerConfig } from "../../src/config.ts";
import { Narrowing } from "../../src/sandbox/egress.ts";
import { Sandbox, type Worker } from "../../src/sandbox/worker.ts";
import { CACHE_DIR, resolveWorkdir } from "../../src/workdir.ts";
import { sandboxState, type SandboxState } from "./state.ts";

const RUNTIME = process.env.DISPAND_SANDBOX_RUNTIME;
const IMAGE = process.env.DISPAND_SANDBOX_IMAGE ?? "";

const output = (child: ChildProcessWithoutNullStreams) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("exit", (code) => done({ code, out }));
  });

/** A project pinned to `pnpm`, with TypeScript to type-check one file. */
const project = async (dir: string, pnpm: string) => {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "probe", private: true, packageManager: `pnpm@${pnpm}`, devDependencies: { typescript: "5.9.3" } }),
  );
  await writeFile(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ["index.ts"] }));
  await writeFile(join(dir, "index.ts"), "export const answer: number = 42;\n");
};

/** npx of a small tool, pnpm's version, its install, a type check and `pnpm dlx`, then what git sees: each step's mark, or where it failed. */
const SCRIPT = `set -e
mount | grep ' /tmp ' | grep -q noexec && echo mark:tmp-noexec
npx -y cowsay@1.6.0 moo | grep -q moo && echo mark:npx
echo "mark:pnpm-$(pnpm -v)"
pnpm install --reporter=silent && echo mark:install
pnpm exec tsc -p . && echo mark:typecheck
pnpm dlx cowsay@1.6.0 moo | grep -q moo && echo mark:dlx
git init -q .
if git status --porcelain --untracked-files=all | grep -q dispand/cache; then echo cache-shown; else echo mark:cache-ignored; fi
`;

describe.skipIf(!RUNTIME)(`a session's package managers on ${RUNTIME}`, () => {
  let state: SandboxState;
  let sandbox: Sandbox;
  const workers: Worker[] = [];

  beforeAll(async () => {
    state = await sandboxState();
    sandbox = new Sandbox({ image: IMAGE, runtime: RUNTIME!, stateDir: state.stateDir, stateSource: state.stateSource });
    await sandbox.sweep();
  }, 120_000);
  afterAll(async () => {
    for (const w of workers) await w.remove().catch(() => undefined);
    await state?.done();
  });

  const run = async (key: string, pnpm: string, narrowing?: Narrowing) => {
    const dir = await resolveWorkdir({ roots: [state.base] } as RunnerConfig, { mode: "per-run", runKey: key });
    await project(dir, pnpm);
    await mkdir(join(state.base, "cli", key), { recursive: true });
    const worker = await sandbox.worker(dir, join(state.base, "cli", key), [], {
      model: false,
      cache: join(dir, CACHE_DIR),
      ...(narrowing ? { narrowing } : {}),
    });
    workers.push(worker);
    return output(worker.probe(["sh", "-c", SCRIPT]));
  };

  test("npx runs a tool, pnpm is the version the project names, installs and type-checks; git sees none of the cache", async () => {
    const { code, out } = await run("pm-open", "9.15.9");
    expect(out, out).toContain("mark:tmp-noexec");
    expect(out, out).toContain("mark:npx");
    expect(out, out).toContain("mark:pnpm-9.15.9");
    expect(out, out).toContain("mark:install");
    expect(out, out).toContain("mark:typecheck");
    expect(out, out).toContain("mark:dlx");
    expect(out, out).toContain("mark:cache-ignored");
    expect(code, out).toBe(0);
  }, 600_000);

  test("Yarn is the version the project names and installs through the worker's proxy", async () => {
    const dir = await resolveWorkdir({ roots: [state.base] } as RunnerConfig, { mode: "per-run", runKey: "pm-yarn" });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "probe", private: true, packageManager: "yarn@4.9.2", dependencies: { "is-number": "7.0.0" } }),
    );
    await mkdir(join(state.base, "cli", "pm-yarn"), { recursive: true });
    const worker = await sandbox.worker(dir, join(state.base, "cli", "pm-yarn"), [], { model: false, cache: join(dir, CACHE_DIR) });
    workers.push(worker);
    const { code, out } = await output(worker.probe(["sh", "-c", 'set -e; echo "mark:yarn-$(yarn -v)"; yarn install && test -d .yarn && echo mark:install']));
    expect(out, out).toContain("mark:yarn-4.9.2");
    expect(out, out).toContain("mark:install");
    expect(code, out).toBe(0);
  }, 600_000);

  test("narrowed to the package registries, they still do, another pnpm version included", async () => {
    // The default registries a narrowed Job keeps (`REGISTRY_HOSTS`, packages/domain/src/git/narrow.ts).
    const narrowing = new Narrowing([
      "registry.npmjs.org",
      "pypi.org",
      "files.pythonhosted.org",
      "index.crates.io",
      "static.crates.io",
      "proxy.golang.org",
      "sum.golang.org",
      "repo.maven.apache.org",
      "rubygems.org",
      "index.rubygems.org",
    ]);
    const { code, out } = await run("pm-narrowed", "10.34.11", narrowing);
    expect(out, out).toContain("mark:npx");
    expect(out, out).toContain("mark:pnpm-10.34.11");
    expect(out, out).toContain("mark:typecheck");
    expect(out, out).toContain("mark:dlx");
    expect(code, out).toBe(0);
  }, 600_000);
});
