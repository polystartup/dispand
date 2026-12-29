import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";

// The packed declarations compile on their own: emitted as `prepack` emits them (`tsconfig.pack.json`), then typechecked with
// nothing of the source beside them. A type the emitter can only write by a name it doesn't declare (an unbound type parameter
// of a library's, say) fails here. Errors in the libraries' own declarations are theirs, and left out; any other fails.

// Inside the package, so the declarations' imports find its dependencies.
const dir = ".declarations-check";
// TypeScript 7 exports no `bin/tsc` path: found beside its package.json, as its `bin` names it.
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
const run = (...args) => spawnSync(process.execPath, [tsc, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

rmSync(dir, { recursive: true, force: true });
try {
  const emitted = run("-p", "tsconfig.pack.json", "--outDir", dir, "--emitDeclarationOnly");
  if (emitted.status !== 0) {
    process.stdout.write(emitted.stdout + emitted.stderr);
    process.exitCode = 1;
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      `${dir}/tsconfig.json`,
      JSON.stringify({
        extends: "../../../tsconfig.base.json",
        compilerOptions: { noEmit: true, skipLibCheck: false, types: ["node"] },
        include: ["./**/*.d.ts"],
      }),
    );
    const checked = run("-p", dir);
    // A compiler that didn't finish (killed, out of memory, its output past the buffer) checked nothing: never a pass.
    const finished = !checked.error && !checked.signal && (checked.status === 0 || /error TS\d+/.test(checked.stdout));
    if (!finished) {
      process.stderr.write(`The packed declarations couldn't be checked: ${checked.error?.message ?? checked.signal ?? checked.stderr}\n`);
      process.exitCode = 1;
    }
    // Every error but those in a dependency's own declarations: one of ours, or the compiler's own (no input, say).
    const ours = checked.stdout.split("\n").filter((line) => /error TS\d+/.test(line) && !/^[^(]*node_modules\//.test(line));
    if (ours.length) {
      process.stderr.write(`The packed declarations don't compile on their own (${ours.length} errors):\n${ours.join("\n")}\n`);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
