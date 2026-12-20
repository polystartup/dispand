// Bundles the CLI into one file, `dist/dispand.mjs`, the package's `bin`: it uses Node's own modules only.
import { copyFileSync, rmSync } from "node:fs";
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
  logLevel: "warning",
});
for (const file of ["LICENSE", "NOTICE"]) copyFileSync(`../../${file}`, `dist/${file}`);
