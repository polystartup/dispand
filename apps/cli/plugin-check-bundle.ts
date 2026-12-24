// How `dist/plugin/check.mjs` is bundled: apart from `build.ts`, so its test builds the same bundle.
// The plugin's reader takes its schemas from modules that also hold the server's procedures and the
// database's tables. Those are top-level constants the check never reads, but esbuild keeps a constant
// whose value is a call; told here that making one has no effect, it drops them, and what only they import.
// Nothing is replaced by a stub: what the check does reach is the server's own code.
import { readFile } from "node:fs/promises";
import { type BuildOptions, type Plugin, transform } from "esbuild";

/** Packages bundled from CommonJS still call `require`. */
export const requireBanner = { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" };

// As esbuild prints a module, a top-level statement starts at the margin, and its other lines are
// indented or start with a closing bracket. One this misses is only kept, and the bundle's test sees it.
const CONSTANT = /^((?:export )?const \w+ = )(.*(?:\n(?:[ })\]].*)?)*);$/gm;

const SOURCES = /[\\/]packages[\\/](domain|runner-protocol)[\\/]src[\\/].*\.ts$/;

const dropUnused: Plugin = {
  name: "drop-unused",
  setup(build) {
    // An import nothing is used of is dropped with its module.
    build.onResolve({ filter: /./ }, async ({ path, pluginData, ...from }) => {
      if (pluginData === dropUnused || !SOURCES.test(from.importer)) return undefined;
      return { ...(await build.resolve(path, { ...from, pluginData: dropUnused })), sideEffects: false };
    });
    build.onLoad({ filter: SOURCES }, async ({ path }) => {
      // Without template literals, no line of a text starts at the margin.
      const { code } = await transform(await readFile(path, "utf8"), { loader: "ts", target: "node26", supported: { "template-literal": false } });
      return { contents: code.replace(CONSTANT, "$1/* @__PURE__ */ (() => (\n$2\n))();"), loader: "js" };
    });
  },
};

export const pluginCheckBundle = {
  entryPoints: [`${import.meta.dirname}/src/plugin/check.ts`],
  bundle: true,
  minify: true,
  platform: "node",
  format: "esm",
  target: "node26",
  banner: requireBanner,
  plugins: [dropUnused],
  logLevel: "warning",
  metafile: true,
} satisfies BuildOptions;
