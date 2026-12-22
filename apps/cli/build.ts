// Bundles the CLI into `dist/dispand.mjs`, the package's `bin`, which uses Node's own modules only,
// and `npx dispand try`'s server into `dist/try/` (loaded only by that command):
//   dist/try/server/server.mjs  the app's server built with the demo shell, the domain, PGlite and the demo
//   dist/try/server/*.wasm|data PGlite's files, which it loads next to its code
//   dist/try/server/skill/      Stem's platform skill, which the domain reads next to its code
//   dist/try/server/db.tar.gz   the database with every migration applied (`snapshot`)
//   dist/try/drizzle/           the migrations, checked against it at start
//   dist/try/client/            the app's client files, the runner's downloads left out
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { build } from "esbuild";

const web = "../web";
/** The demo's web build, apart from the app's own `dist/client` and `dist/server`: those never hold the demo shell. */
const webOut = `${web}/dist/try`;

rmSync("dist", { recursive: true, force: true });
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/dispand.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  banner: { js: "#!/usr/bin/env node" },
  // The runner's install script this release runs in the VM: it never fetches another one.
  define: { CLOUD_INIT: JSON.stringify(readFileSync("../../deploy/runner/cloud-init.sh", "utf8")) },
  logLevel: "warning",
});
for (const file of ["LICENSE", "NOTICE"]) copyFileSync(`../../${file}`, `dist/${file}`);

// The web app with the demo shell (`apps/web/src/shell/try.tsx`), production mode compiled in.
// Vite's own script, run by this Node: no shell, on Windows too.
const viteBin = `${dirname(createRequire(`${process.cwd()}/${web}/package.json`).resolve("vite/package.json"))}/bin/vite.js`;
const vite = spawnSync(process.execPath, [viteBin, "build", "--outDir", "dist/try", "--emptyOutDir"], {
  cwd: web,
  stdio: "inherit",
  env: { ...process.env, DISPAND_WEB_SHELL: "src/shell/try.tsx", NODE_ENV: "production" },
});
if (vite.status !== 0) throw new Error("the demo's web build failed");

const pglite = dirname(createRequire(`${process.cwd()}/${web}/package.json`).resolve("@electric-sql/pglite"));
await build({
  entryPoints: ["src/try/server.ts"],
  outfile: "dist/try/server/server.mjs",
  bundle: true,
  minify: true,
  platform: "node",
  format: "esm",
  target: "node26",
  // The app's built server, resolved from the web app (its packages are there); the native PostgreSQL driver and
  // Kerberos are optional and never used on PGlite.
  alias: { "@dispand/web": `${webOut}/server/server.js` },
  nodePaths: [`${web}/node_modules`],
  external: ["pg-native", "kerberos"],
  // Packages bundled from CommonJS still call `require`.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "warning",
});
for (const file of ["pglite.wasm", "pglite.data", "initdb.wasm"]) copyFileSync(`${pglite}/${file}`, `dist/try/server/${file}`);
cpSync("../../packages/domain/src/assistant/skill", "dist/try/server/skill", { recursive: true });
cpSync("../../packages/domain/drizzle", "dist/try/drizzle", { recursive: true });
cpSync(`${webOut}/client`, "dist/try/client", { recursive: true, filter: (path) => !/[\\/]client[\\/]runner([\\/]|$)/.test(path) });
rmSync(webOut, { recursive: true, force: true });

const server = (await import(new URL("dist/try/server/server.mjs", import.meta.url).href)) as typeof import("./src/try/server.ts");
writeFileSync("dist/try/server/db.tar.gz", await server.snapshot());
// The bundle's modules keep timers (the app's, PGlite's) that would hold the build open.
process.exit(0);
