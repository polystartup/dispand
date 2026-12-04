import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { runnerHub } from "./vite-plugin-hub.ts";

// The web shell this build fills its places with (`src/shell/contract.ts`): a path relative to
// this folder, or absolute. Without it, `#web-shell` is `package.json`'s, no shell.
const shell = process.env.DISPAND_WEB_SHELL ? resolve(import.meta.dirname, process.env.DISPAND_WEB_SHELL) : null;
if (shell && !existsSync(shell)) throw new Error(`DISPAND_WEB_SHELL names no file: ${shell}`);
// The commit this build is made from (the image workflows and other packs give it), for the runner
// image built from the same commit (`src/server/build-id.ts`). Without it, Settings names `latest`.
const commit = process.env.DISPAND_COMMIT ?? "";
if (commit && !/^[0-9a-f]{40}$/.test(commit)) throw new Error("DISPAND_COMMIT must be a full commit hash (40 hex characters)");

// The router's code splitting has route files import `lazyRouteComponent` from the router: they get
// `src/lib/lazy-route.ts`'s, which doesn't reload a page being left, and the rest of the router through it.
const lazyRoute: Plugin = {
  name: "dispand-lazy-route",
  enforce: "pre",
  resolveId: (source, importer) =>
    source === "@tanstack/react-router" && importer?.startsWith(resolve(import.meta.dirname, "src/routes") + "/")
      ? resolve(import.meta.dirname, "src/lib/lazy-route.ts")
      : null,
};

export default defineConfig(({ command }) => ({
  server: { port: 3000 },
  // Each bundle's packages and their licence texts, which the image's third-party notices take in
  // (`scripts/third-party-notices.ts`).
  build: { license: { fileName: ".vite/licenses.json" } },
  resolve: { tsconfigPaths: true, ...(shell && { alias: { "#web-shell": shell } }) },
  // PGlite loads its wasm and data files next to its own code: keep it out of the bundle. The
  // PostgreSQL driver too: its telemetry hooks it as it loads (`telemetry-preload.mjs`), which a
  // bundled copy never does. pdf.js loads its worker module next to its own code too.
  ssr: { external: ["@electric-sql/pglite", "pg", "pdfjs-dist"] },
  // The built server imports the domain package instead of a copy of it, so another entry that
  // imports both (`openDb` next to `buildApp`) gets one domain module, and the domain finds its own
  // migrations and skill files. Its message catalogs are data: inlined. (`ssr.external` would skip
  // the workspace's subpaths, which resolve to `.ts` sources.)
  ...(command === "build" && { environments: { ssr: { build: { rolldownOptions: { external: [/^@dispand\/domain(\/(?!.*\.json$)|$)/] } } } } }),
  // Names the build for the server to send (`src/server/build-id.ts`): open tabs compare it with the one that served them.
  ...(command === "build" && {
    define: { "import.meta.env.DISPAND_BUILD_ID": JSON.stringify(randomUUID()), "import.meta.env.DISPAND_COMMIT": JSON.stringify(commit) },
  }),
  plugins: [lazyRoute, tailwindcss(), tanstackStart(), viteReact(), runnerHub()],
}));
