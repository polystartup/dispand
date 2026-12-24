// Bundles the CLI into `dist/dispand.mjs`, the package's `bin`, which checks the Node version and loads
// `dist/main.mjs`, the commands; both use Node's own modules only. `dist/plugin/check.mjs` is the check of
// `npx dispand plugin check`: the domain's plugin reader without the server (`plugin-check-bundle.ts`), loaded only by that command
// and `plugin new`, which copies `dist/plugin/law-firm/`. And `npx dispand try`'s server into `dist/try/` (loaded only by that command):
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
import { pluginCheckBundle, requireBanner } from "./plugin-check-bundle.ts";

const web = "../web";
/** The demo's web build, apart from the app's own `dist/client` and `dist/server`: those never hold the demo shell. */
const webOut = `${web}/dist/try`;

rmSync("dist", { recursive: true, force: true });
// The first file runs on any Node from 12 on, so an older one hears it is too old rather than a syntax error.
await build({
  entryPoints: ["src/bin.ts"],
  outfile: "dist/dispand.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node12",
  // Every Node that runs ES modules has `import()`; esbuild's table would turn it into a `require`.
  supported: { "dynamic-import": true },
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  // The runner's install script this release runs in the VM: it never fetches another one. And the runner's
  // Tart image it clones, by digest (DISPAND_TART_IMAGE, given by the release): none, it installs on Ubuntu.
  // The server's Compose project `self-host` writes: the reference one, never a copy kept by hand.
  define: {
    CLOUD_INIT: JSON.stringify(readFileSync("../../deploy/runner/cloud-init.sh", "utf8")),
    TART_RUNNER_IMAGE: JSON.stringify(process.env.DISPAND_TART_IMAGE ?? ""),
    COMPOSE_YAML: JSON.stringify(readFileSync("../../deploy/compose.yaml", "utf8")),
  },
  logLevel: "warning",
});
const pluginCheck = await build({ ...pluginCheckBundle, outfile: "dist/plugin/check.mjs" });
// The example `plugin new` copies.
cpSync("../../examples/law-firm", "dist/plugin/law-firm", { recursive: true });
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
const bundled = await build({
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
  banner: requireBanner,
  logLevel: "warning",
  metafile: true,
});
for (const file of ["pglite.wasm", "pglite.data", "initdb.wasm"]) copyFileSync(`${pglite}/${file}`, `dist/try/server/${file}`);
cpSync("../../packages/domain/src/assistant/skill", "dist/try/server/skill", { recursive: true });
cpSync("../../docs/user", "dist/try/server/guide", { recursive: true });
cpSync("../../packages/domain/drizzle", "dist/try/drizzle", { recursive: true });
cpSync(`${webOut}/client`, "dist/try/client", { recursive: true, filter: (path) => !/[\\/]client[\\/](runner|\.vite)([\\/]|$)/.test(path) });

// The third-party notices of what the demo ships, as the image writes them (see the Dockerfile): the
// packages the server and check bundles hold (esbuild's inputs), those the web build's bundles hold (Vite's
// lists), and those its stylesheet holds.
const packages = new Set(
  Object.keys({ ...bundled.metafile.inputs, ...pluginCheck.metafile.inputs }).flatMap(
    (input) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1] ?? [],
  ),
);
const styles = ["tailwindcss", "tw-animate-css", "@fontsource-variable/hanken-grotesk", "@fontsource-variable/sora"].map(
  (name) => `${web}/node_modules/${name}`,
);
const notices = spawnSync(
  process.execPath,
  [
    "../../scripts/third-party-notices.ts",
    "dist/THIRD_PARTY_NOTICES.md",
    `${webOut}/client/.vite/licenses.json`,
    `${webOut}/server/.vite/licenses.json`,
    ...styles,
    ...packages,
  ],
  { stdio: "inherit" },
);
if (notices.status !== 0) throw new Error("the third-party notices failed");
rmSync(webOut, { recursive: true, force: true });

const server = (await import(new URL("dist/try/server/server.mjs", import.meta.url).href)) as typeof import("./src/try/server.ts");
writeFileSync("dist/try/server/db.tar.gz", await server.snapshot());
// The bundle's modules keep timers (the app's, PGlite's) that would hold the build open.
process.exit(0);
