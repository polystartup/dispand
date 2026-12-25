import { cpSync, mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { argv } from "node:process";

// pnpm runs prepack in the package directory. Repacking must drop obsolete output,
// including skill files removed since the last build.
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
cpSync("../../NOTICE", "dist/NOTICE");
// An asset is a path under src, or `<path in dist>=<source>` for one kept elsewhere in the repository.
for (const asset of argv.slice(2)) {
  const [to, from = join("src", to)] = asset.split("=");
  cpSync(from, join("dist", to), {
    recursive: true,
    filter: (path) => !basename(path).startsWith("."),
  });
}
