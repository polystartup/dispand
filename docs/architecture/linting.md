# Linting

What checks the code before it merges, and why Oxlint does it.

## What runs

- `pnpm run lint`: Prettier's check, then Oxlint (`.oxlintrc.json`, about 5 seconds), then
  dependency-cruiser (`.dependency-cruiser.js`), then Knip (`knip.json`). It is what to run before
  pushing.
- `pnpm run lint:types`: `oxlint --type-aware`, the same rules plus those that need TypeScript's
  types, checked by `oxlint-tsgolint`. One process lints the whole repository in about a minute
  and up to 4 GB of memory. CI runs it in a job of its own, "Type-aware lint".
- Both fail on a warning (`--deny-warnings`), and an `eslint-disable` comment that no longer
  hides anything is a warning.

The rules are the ones ESLint ran before, as Oxlint's own ports:

- ESLint's recommended rules.
- typescript-eslint's recommended rules, and its type-checked ones with `no-deprecated`.
- The Rules of Hooks and the React Compiler's checks, from eslint-plugin-react-hooks.
- eslint-plugin-jsx-a11y's recommended set.
- Our own rules: OpenTelemetry stays inside `telemetry/`, no `crypto.randomUUID` in code a browser
  runs (it lacks it over plain HTTP), at most 5 parameters, and at most 150 lines per function, with
  the older files capped where they stood.

Two ESLint plugins run inside Oxlint as JS plugins: eslint-plugin-i18next (no user-visible
literal in JSX) and eslint-plugin-better-tailwindcss (no class Tailwind doesn't know). JS plugins
resolve from the config file's folder, so `.oxlintrc.json` stays at the root. The existing
`eslint-disable-next-line` comments work unchanged: Oxlint reads `react-hooks/` and `jsx-a11y/`
names as its own ports.

Knip fails on a file, dependency or export nothing uses. A file that runs by path or outside the
import graph (a test fixture started by path, a service worker) goes in `entry` in `knip.json`.
The files named in a package's `exports` are the hosted app's API, so Knip never reports them.
An export kept on purpose gets a `/** @public */` tag. An export its own file still uses is not
reported (`ignoreExportsUsedInFile`), so dead code shows up once its last use goes away. Exports
under `apps/web/src/components/ui/` are not reported on purpose: they are the vendored shadcn
components, kept whole so an update replaces a file instead of editing it.

## Why Oxlint

The product kit chose Biome for its products as one fast tool with no plugin setup. Dispand needs
checks Biome can't express, so it uses Oxlint instead and keeps Prettier for formatting. We
compared both against ESLint on 2026-12-04 with Oxlint 1.94.0, oxlint-tsgolint 7.0.2007,
typescript-eslint 8.74.0 and Biome 2.6.10:

- **Type-aware rules.** We seeded a file with one violation per case: 26 cases across the 23
  type-aware rules we use. typescript-eslint and Oxlint each flagged all 26, on the same lines.
  Biome flagged 13. It has no rule for the `no-unsafe-*` family, `unbound-method`, enum
  comparisons or template expressions, and its type-aware rules are all in its nursery.
- **Tailwind and i18n.** On a seeded component, ESLint and Oxlint, with the two plugins, reported
  the same 7 problems on the same lines. That includes both strings of a ternary in JSX text.
  Biome has no rule that checks a class against Tailwind's.
- **Speed and memory.** Oxlint takes about 5 seconds where `eslint .` took about 39. The
  type-aware run takes about a minute in one process. ESLint's took 90 seconds and 3 GB for
  `packages/domain` alone.
- **Migration.** The options, allow-lists, test relaxations and per-file caps carried over as
  they were. On main, Oxlint found 15 problems ESLint didn't (below), and no disable comment
  needed rewriting.

## Where Oxlint differs from ESLint

Stricter, so the code changed with the move:

- tsgolint's `no-misused-promises` has no exemption for a `.finally` callback that returns a
  promise, which typescript-eslint has. `.finally` waits for that promise. Write
  `withCleanup(work, cleanUp)` (`apps/runner/src/sessions.ts`) or `try`/`finally` with `await`
  instead. A callback that drops the promise would stop the wait.
- The jsx-a11y port wants `aria-checked` on a checkbox with the `switch` role:
  `components/ui/switch.tsx` sets it from `checked`.
- The jsx-a11y port takes a `td`'s implicit role to be `gridcell`. The config allows the explicit
  `role="gridcell"` that Grid's cells keep for the tests.
- The React Compiler port flags `new Date()` as a component's default parameter.
- `no-unsafe-optional-chaining` sees through an `as` cast.
- The type-aware rules also cover `bench/`, `scripts/` and the root files.

Lost:

- `react-hooks/config` and `react-hooks/gating`: Oxlint has no port of them, and nothing here
  triggers them.
- `no-undef` runs only on the plain JavaScript files, through Oxlint's nursery rule, which
  ignores `/* global */` comments: globals are declared in the config instead.
- `no-useless-assignment` is in Oxlint's nursery and stays off.
- `no-dupe-args` and `no-octal`: Oxlint leaves them to strict mode, and all our modules are
  strict.

## Risks

- JS plugins are in alpha, outside Oxlint's semver, so `oxlint` and `oxlint-tsgolint` are pinned
  to exact versions. Each update is checked against the two plugins.
- tsgolint checks types with TypeScript 7.0, while `tsc` stays on 6. No difference has shown up.

## Revisit

- **Biome**, which is the kit's choice, once it has each of these outside its nursery: a
  Tailwind class check, the type-aware rules above, `no-deprecated` with an allow-list, and the
  options of `no-misused-promises` and `only-throw-error`. It must also pass the 26-case seeded
  file without new false positives.
- **Back to ESLint** if any of these happens:
  - an Oxlint update fails that seeded file;
  - a JS plugin release breaks i18next or better-tailwindcss and no fix follows;
  - tsgolint's false positives spread beyond `.finally`;
  - the type-aware run outgrows the memory it has.
- **oxfmt** replaces Prettier once it has a stable release.
