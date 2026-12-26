# Agent guidelines for Dispand

What Dispand is and for whom: `docs/PRODUCT.md`. How it is built: `docs/ARCHITECTURE.md`.
Work in progress: the GitHub issues. Design documents, plans and task contracts live outside
this repository.

Security: `SECURITY.md` holds the policy and the invariants with their tests, `docs/security/`
who can attack and the model per trust boundary. A change to the security model updates
`SECURITY.md` or `docs/security/`.

Public repository: nothing identifying anyone goes in. Commits and pull requests carry no
personal e-mail address and no detail of private infrastructure. Workflows run on GitHub-hosted
runners.

## Checks

Tool versions come from `.mise.toml` (`mise install`). Before pushing, run:

```sh
pnpm install
pnpm run lint && pnpm run typecheck && pnpm --filter <each changed package> run test
```

CI runs the whole suite, build and end-to-end tests included (`.github/workflows/ci.yml`), on
every push to a pull request and again in the merge queue; on `main`, only the unit tests run, for
SonarQube Cloud's coverage. A lower pull request of a stack runs only the quick
checks: the one on top and the merge queue run the rest (`.github/workflows/stack.yml`; the
`full-ci` label runs everything; with the repository variable `HEAVY_IN_QUEUE_ONLY` set to `true`, every
pull request runs only the quick checks and the merge queue the rest). Pull requests must also pass the scrub
check (`.github/scrub.sh`, run by `.github/workflows/scrub.yml` from `ci.yml`; a legitimate match is listed
in `.github/scrub-allow.txt`) and dependency review (`.github/workflows/dependency-review.yml`),
and their description follows the sections of `.github/pull_request_template.md`. `All checks`
(`ci.yml`) is the one result the merge queue needs from every CI job: a new job goes in its `needs`,
except `test-results` (the upload to Mergify Test Engine), which must never hold a merge.
The merge queue is Mergify's (`.mergify.yml`): it lands each pull request of a batch as its own
squash commit, so every one is a push to `main`, with its own `main` runs and images.

## Standing rules

- Where a maintained, standard-shaped library exists for a surface or subsystem (the official
  MCP TypeScript SDK, the Agent Plugins specification's loading rules, Better Auth, the UI
  component set already in use), use it. A change that builds such a thing by hand says why no
  library fits.
- User docs are in `docs/user/` (rules in `docs/user/_conventions.md`, checked by `pnpm run lint`):
  a change that alters what a person sees or does (labels, defaults, limits, settings, steps,
  environment variables) updates them in the same pull request.
- Once the telemetry module exists, every new module ships its traces, metrics and structured
  logs in the same pull request, and no secret may reach telemetry.

## Review guidelines

What a real problem looks like here (report it with the file, the line, what triggers it and
what happens then):

- An API procedure without the authorization it needs, or a public one (outside the gates,
  below) that wasn't meant to be public.
- Input not validated by the procedure's Zod schema, or an error leaking internals to clients.
- A database migration that can't run on the existing data. While Dispand is a prototype, a
  migration may rewrite or delete existing rows instead of preserving them: don't report that.
- A test weakened so it no longer guards what it did (deleted assertion, skipped test,
  widened expectation).
- A secret in the code, a log, a client bundle or a commit; anything that sends a secret
  (token, key, code, password) to the browser.
- An oRPC procedure that skips the gates (`signedIn`, `member`, `manager`, `orgOwner`) without
  being one of the few meant to be public, or a `member` procedure that changes what only a manager may.
- Runner code that widens what the server may make it run: the runner's local config
  (`roots`, `allowBypass`) and its denied settings files must stay out of the server's reach.
  The container runner allows bypass mode without `allowBypass` on purpose: its worker container is the sandbox.
- A change to the runner protocol without a version bump.
- Publishing any port in `deploy/compose.yaml` but the app's 3000 (which only the reverse proxy
  may reach), or reading a client-IP header other than `X-Real-IP`.
- An attachment served inline without its first bytes being sniffed as a raster image, or a
  file path built from anything but the owner id and the attachment id.
- A procedure, scheduler path, engine step, runner message or tool call added without its
  span, metric or log (`packages/domain/src/telemetry/`), or telemetry that records content
  (a row value, a prompt, a message, a tool's arguments or result, an answer) or an error's
  message: only ids, names, counts, durations and kinds; a metric attribute not listed in
  `telemetry/metrics.ts`.
- A migration that re-creates or replaces `dispand_workspace_limit()` (a trigger function) or
  `dispand_purge_person()`: only the migration that adds each may define it.
- A `SECURITY DEFINER` function other than `dispand_purge_person()`, or one whose `search_path` isn't pinned
  (`pg_catalog, public, pg_temp`), whose names aren't schema-qualified, or that doesn't re-check
  inside it every condition its caller would (who may be acted on, and when).
- A path that changes state without its Audit row (a Job's life, checkpoints, Questions,
  Approvals, consults, platform calls, tool actions, polls, events, memory writes), or an
  Audit row whose details hold content (a value, a prompt, a message, an answer, a path, a URL
  or an error's words) rather than ids, names, counts and kinds.
- A budget, a limit per Job, a model's price or the budget time zone written by anything but a
  person through a manager procedure, or an agent applying an item of a proposal that a person who
  manages the workspace approved, their role read in the transaction that writes. The budget Stem starts with,
  written as its agent is made, is the exception.
- A new default model of Claude Code or Codex without its row in `packages/domain/src/spending/prices.ts`,
  at the rates on its provider's pricing page: unpriced, it counts at the provider's dearest rates, many
  times its cost.

Don't report:

- Amounts in cents, prices in millionths of a dollar and the budget time zone in a budget's Audit
  rows (`budget.*`, and `job.paused` at a budget): they are a person's own settings, never content.
- Hardening ideas with no concrete way for someone to reach the problem (who, from where,
  what they gain).
- Formatting and lint: the linter decides.
