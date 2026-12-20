// Bundles the CLI into one file, `dist/dispand.mjs`, the package's `bin`: it uses Node's own modules only.
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { build } from "esbuild";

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
