/**
 * Names the build this server runs: `vite.config.ts` gives each `vite build` its own, so every
 * server of one image answers the same and a new image answers another. A development server has no
 * build; it and a build made without that setting answer "development", so no tab is ever behind.
 */
export const BUILD_ID = (import.meta.env.DISPAND_BUILD_ID as string | undefined) ?? "development";

/** The commit this build was made from (`DISPAND_COMMIT` at `vite build`), or undefined: names the runner image Settings gives. */
export const COMMIT = (import.meta.env.DISPAND_COMMIT as string | undefined) || undefined;

/** The header every API response carries it in, for the page to compare with its own (`lib/build-watch.ts`). */
export const BUILD_HEADER = "dispand-build";
