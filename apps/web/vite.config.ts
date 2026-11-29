import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { runnerHub } from "./vite-plugin-hub.ts";

// The web shell this build fills its places with (`src/shell/contract.ts`): a path relative to
// this folder, or absolute. Without it, `#web-shell` is `package.json`'s, no shell.
const shell = process.env.DISPAND_WEB_SHELL ? resolve(import.meta.dirname, process.env.DISPAND_WEB_SHELL) : null;
if (shell && !existsSync(shell)) throw new Error(`DISPAND_WEB_SHELL names no file: ${shell}`);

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
  ...(command === "build" && { define: { "import.meta.env.DISPAND_BUILD_ID": JSON.stringify(randomUUID()) } }),
  plugins: [tailwindcss(), tanstackStart(), viteReact(), runnerHub()],
}));
