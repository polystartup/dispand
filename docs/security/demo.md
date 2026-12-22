# The demo, to the computer it runs on and to a real install

`npx dispand try` (`apps/cli/src/try.ts`) runs a disposable demo: the real server, on a database in
memory, with a sign-in link instead of a password, a scripted model and a scripted runner. What
must never happen, and what keeps it so:

- **A normal install never gets the demo's sign-in or scripts.** The sign-in link
  (`apps/cli/src/try/server.ts`) and the scripted model and runner (`packages/fakes`) are only in
  the CLI's own bundle, built by `apps/cli/build.ts`. No server code imports them: the
  `demo-stays-out` rule of `.dependency-cruiser.js` (run by `pnpm run lint`) fails on any import
  from `apps/web`, `apps/runner`, `packages/domain` or `packages/runner-protocol` into them. The
  Docker image and the published `@dispand/web` are built without the CLI, so no setting or
  environment variable of an install turns them on.
- **The demo is reachable from this computer only.** It listens on `127.0.0.1`, on a free port.
  Its sign-in link holds 32 random bytes, works once, and is printed or opened only for the person
  who ran the command. Anyone else on the same computer who can read that terminal or the
  process's memory could already act as that person.
- **It reaches nothing past this computer on its own.** No model, update, directory, telemetry or
  push call: the scripted model listens on `127.0.0.1` and the server makes no other call. Only an
  action the person takes that names an address on the internet (syncing a plugin marketplace,
  adding a tool server) reaches it, as in an install.
  `apps/cli/test/try-smoke.mjs` (CI's `npx dispand try` job, on Linux, macOS and Windows) runs the
  packed command with `test/no-network.mjs`, which refuses and reports any connection to another
  host, any UDP send and any process started. What `npx` downloads to start it is outside this.
  With Node's own proxy support on (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`), Node would send
  the demo's calls to itself, sign-in included, to the proxy, and that can't be turned off from
  inside the process: the demo then refuses to start, before any request (`proxied`, tested in
  `apps/cli/src/try.test.ts`). Proxy support turned on in a Node configuration file isn't
  detected, on purpose: all a proxy would see is a throwaway password for a server it can't reach.
- **It never touches the person's own Dispand.** It drops `DISPAND_*`, `BETTER_AUTH_*`, `OTEL_*`,
  provider keys (`ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, `*_API_KEY`), `DATABASE_URL`,
  `PORT` and `HOST` from its environment before its server loads (`scrub`, tested in
  `apps/cli/src/try.test.ts`; the smoke test sets each one to an address it must not reach). Its
  secrets are random per start, its files sit in a new temporary directory, and it reads no runner
  configuration or CLI login.
- **Its data doesn't outlive it.** The temporary directory is removed at exit, Ctrl-C included.
  After a crash, the next start removes the demos' directories whose process is gone, and only
  those (`sweep`, tested in `apps/cli/src/try.test.ts`).
