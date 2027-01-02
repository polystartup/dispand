# A session, to the machine it runs on

- **The runner's container image runs each session's CLI in a worker of its own** (the sandbox
  contract, `apps/runner/src/sandbox/worker.ts`). The supervisor keeps the pairing token, the CLI
  logins, the permission broker and the path checks. Its workers are named by digest at build,
  started under gVisor (`runsc`, named on every launch: a missing runtime fails the launch), as
  the supervisor's own non-root user, on a read-only image, with no capability and no new
  privileges, and within limits of memory (4 GiB, swap included, which covers its tmpfs too), CPUs (2,
  at most the host's), processes (4096) and size of each tmpfs (1 GiB): one session can't take the
  host's resources from the others. Only the runner's own config changes them (`workerLimits`),
  never the server. Docker enforces them through the host's cgroups; a host that can't (rootless
  Docker without cgroup v2 delegation) starts workers without them, which the runner doesn't check.
  A worker's run folder and transcripts share the runner volume's disk, with no quota of their own. Under gVisor a worker gets no OCI seccomp profile (`seccomp=unconfined`): gVisor's
  own kernel is the boundary, its host-side filters stay, and runsc ignored that profile until
  release 20261123.1, whose default (Docker's) would stop Codex's sandbox (bubblewrap) from making
  its namespaces. Under runc, Docker's default profile stays. Each mounts only its session's run
  folder (at the path the supervisor uses) and that conversation's transcripts
  (`<roots[0]>/cli/<runKey>`: Claude Code's `projects/`, Codex's `sessions/`), plus, read-only at
  `/opt/claude-code`, the Claude Code the supervisor installed on its volume at its first start
  (`apps/runner/src/claude-code.ts`: the image's own lockfile, each package checked against its
  integrity hash by `npm ci`, which runs no install script; npm skips an optional package that fails
  the check, so the install is kept only if the platform's native package is there, then the
  supervisor runs Claude Code's install script, which links that package's binary, and requires a
  `claude --version` that answers; no image holds it), its
  session's own skill packages (their folder in the supervisor's state, at the same path: never
  another session's, nor the rest of the state; see [plugins.md](plugins.md)) and its granted native
  plugins; each CLI's home is a fresh tmpfs at every launch, so nothing a worker wrote
  loads again as settings, hooks or plugins, and a conversation resumes in a fresh worker from
  its workspace and transcript alone. Every worker and its network carry their supervisor's
  container id: at each start, before taking any session or resume, the supervisor removes what
  a previous run of its own left and waits until the runtime confirms each is gone. A worker
  gets none of the supervisor's environment: only variables the runner set for that launch. A
  session counts as ended once the runtime confirms its worker, and every process in it, is
  gone. A session's run folder holds `.dispand/cache` (`CACHE_DIR`, `workdir.ts`), with a `.gitignore` of `*`: only that
  session's workers, its CLI's and its command worker, are pointed at it (`npm_config_cache`, `COREPACK_HOME`,
  `XDG_CACHE_HOME`), so npx, Corepack and `pnpm dlx` keep and run there what they download, never on the noexec `/tmp`;
  no plugin, check or tool worker is. It goes with the run folder, as anything else a session wrote there.
- **A worker's only route is its supervisor** (`apps/runner/src/sandbox/egress.ts`). Each worker
  is alone on an internal Docker network with no host address on it (`inhibit_ipv4`), a /29 of
  `198.19.0.0/17`, which the supervisor joins and listens on. Through it, a worker reaches the network only by `CONNECT`:
  the supervisor resolves the name, refuses it if any address it resolves to is a metadata or
  other host-only credential endpoint (AWS, GCP, Azure, Alibaba, Oracle, Linode; in any IPv4 or IPv6 form),
  loopback, link-local, one of the host's addresses (read at each check by a
  helper on the host's network, the runner's own code with no capability, since a supervisor in a
  container can't see them; `DISPAND_HOST_ADDRESSES` adds addresses where Docker's network isn't
  the machine's, as under rootless Docker; no answer refuses the check) or inside a network the supervisor is on (its bridge and the
  host's gateway, other containers, every other worker), and connects to an address it
  checked. Other private destinations stay reachable, as from the machine. The runner's model
  keys (`modelKeys`, set on the machine with `dispand-runner model-key`) are never in a worker:
  the supervisor forwards only a configured provider's model operations (Anthropic's
  `/v1/messages` and `count_tokens`, OpenAI's `/v1/responses`) to that provider's own origin,
  replacing the worker's credentials with the key, and never follows a redirect. Every charged call it forwards (all but `count_tokens`) is reported as the session's
  usage from the provider's own counts in the response (`forwardedCall`, `apps/runner/src/usage.ts`), or as an
  estimate when it is cut before they come (from the request's size, and the content it streamed), so a process
  in the worker other than the CLI can't spend the key unseen; the CLI's own reports are then dropped, as they
  count the same calls. It reads each request whole (at most 32 MiB, 413 past it) before sending it: once the server holds the session at a
  limit, it refuses every call (403) until the session ends, and it refuses an OpenAI response asked to run in
  the background, which would go on where it can neither count nor stop it. Not counted: a provider's fees
  per use of its own server tools (such as web search or image generation), which the CLIs' reports never held either.
  A Job's worker also gets a `/git/` route on that listener, a personal relay's too (`git-route.ts`): its git's own
  config (`GIT_CONFIG_PARAMETERS` in its environment, as `git -c` gives it) sends `https://github.com/`, `git@github.com:` and `ssh://git@github.com/`
  there, and the supervisor forwards only git's smart HTTP (`info/refs` with a `service`, `git-upload-pack`,
  `git-receive-pack`) on a path of plain names to its server's Git gateway (`/git/job/<host>/…`) with the Job's token,
  which the worker never holds, nothing else of the request's headers but git's own, never following a redirect;
  a negotiation is read whole, at most 16 MiB (413 past it) and 32 MiB for all the worker's at once (503), and
  sent with its length. The
  server decides the rest (`docs/security/services.md`); a worker that changes the config only loses its own access.
  When the worker ends, its listener, every connection through it and its network go.
  Every process the runner starts is classified in `apps/runner/src/sandbox/launch-sites.test.ts`:
  in the image, a session's CLI, command and model discovery each run in a worker, and a
  plugin's server (code from Dispand, in a session or a poll) runs in a worker of its own, its
  files read-only and its data folder writable; only the docker client, the machine's own
  runner tools and CLIs' start-up checks run in the supervisor.
- **A runner tool with its own image runs in a worker of its own** (`sandbox.image` in the
  runner's config, pinned by digest: the Browser). Such a server reads what any site sends it, and
  a browser runs with its own sandbox off, so a hostile page may get code execution in it: the
  worker is what holds. Its listing and each session's use start a worker from that image
  (`Sandbox.toolWorker`, `serveToolInWorker`), with the config's `command` as entrypoint, under
  the sandbox contract, plus: an empty scratch folder of its own, a tmpfs of 256 MiB, as its only
  writable folder (no bind mount at all: no run folder, no transcripts, no Claude Code, nothing of
  the runner's home, config or state disk), only its own
  `env`, no model forwarder (`model: false`: every request but a CONNECT gets 403), fixed limits
  (`TOOL_LIMITS`: 1.5 GiB, which its tmpfs mounts count in, `/tmp` and the homes at 512 MiB each; 512
  processes), and a **public-internet-only route**: on top of the
  list above, the proxy refuses every private and special-purpose range (RFC 1918, shared,
  benchmarking, documentation, multicast, reserved; IPv6 outside global unicast, NAT64, 6to4 and
  Teredo, AS112; `PUBLIC_ONLY` in `runner-protocol/src/public-only.ts`), on every address the name resolves to, and connects to the
  address it checked; it tunnels to port 443 only, so plain http and other services have no route.
  A refused address fails in the tool as a bare network error, so `mcp-proxy` adds to each of its failed
  results what this route refuses (`PUBLIC_ONLY_NOTE`), for the agent to tell the person why.
  **One exception, in a session: its own app** (`apps/runner/src/sandbox/own-app.ts`). The session's tool worker opens
  `http://localhost:<port>` and `http://127.0.0.1:<port>` at that port of the session's own worker, for the agent to check
  an app it runs there (a dev server). The supervisor maps those names to the address it read from Docker for that
  session's worker, never to anything the request names or a lookup returns: no other worker, the host, the supervisor
  nor any network. The tool's worker gets the proxy as Playwright's own setting (`PLAYWRIGHT_MCP_PROXY_SERVER`), so
  Chromium sends loopback names to the supervisor instead of its own loopback. Only the agent's own navigation and the app
  itself get through: a plain http request needs Chromium's `Sec-Fetch-Site` to be `none`, `same-origin` or `same-site`,
  and a WebSocket (a tunnel, where Chromium sends no fetch metadata) one `Origin` of `http://localhost` or
  `http://127.0.0.1`; anything else, a missing header included, is refused before it reaches the app. Chromium sends that
  metadata only to addresses it trusts, which loopback names are and a made-up name isn't. So a public page's
  requests, images, frames, forms, links, script navigations and WebSockets into the app are refused (checked in the
  pinned browser and on gVisor in `test/sandbox/browser.test.ts`). A redirect from a public site of a page the agent
  itself opened arrives as the agent's own navigation: the site can send the agent to a page of its app, whose answer
  only the agent sees. Over https those names reach nothing. A listing's worker, outside a session, has no such route.
  **A narrowed session** (`Narrowing` in `egress.ts`, `session.narrow` in `sessions.ts`). Once its Job holds private code
  (see services.md), one `Narrowing` per session, shared by its command worker, tool workers and plugin workers and
  registered before any of them starts, refuses every CONNECT but one to a listed name, as written, on port 443: a bare
  address, another port or an unlisted name gets 403 before any lookup, checked again after it; the tunnels already
  open to another host are cut. It only narrows: a second list keeps the names in both. It limits where a session can reach and isn't a guarantee that
  nothing leaves (see services.md). A tool route with its own app
  (the browser) reaches only that app once narrowed. A runner without a sandbox answers `session.narrow` with an error
  and refuses a start that carries `narrowed`: no proxy stands between its CLI and the internet.
  Corepack and Yarn go through the same proxy (`--use-env-proxy`, `YARN_HTTPS_PROXY`), so a narrowed session reaches
  npm's registry for npx and pnpm, and never Yarn's own hosts (`repo.yarnpkg.com`, `registry.yarnpkg.com`).
  **Accepted:** whoever runs code inside the browser's worker (a hostile page with a Chromium exploit, the browser's own
  sandbox being off) can write any header, and so reach every port of that session's app while the session lasts: what
  that app serves (often the files of its run folder), and what it forwards to. They reach no other session, nothing of
  the runner, its host or its network, and no credential: the session's worker holds no token, key or login.
  Its output can't grow anything outside it either: `mcp-proxy` reads it one message at a time (the rest waits in
  its pipe) and stops a server whose message passes 64 Mi characters (`MAX_LINE`), Docker keeps no log of it
  (`--log-driver none`), and an image that declares a volume, which Docker would back with the host's disk, is refused. One worker per session: the session ends only once the runtime confirms it is gone. It never polls, whatever its config says. It runs only under gVisor: under
  runc, or on the bare install, a session that names it is refused before it starts, and its
  listing too. The supervisor pulls the configured images at its start (a session never waits on
  a registry: each start runs `--pull never`); until Docker holds one, the tool says it isn't
  ready yet. Only the runner's own config names the image and the limits: the server only names
  the tool. Out of scope: what any internet client can do, browsing public sites and sending them
  what the agent typed (those actions ask, see the catalog's Browser entry).

  **Watching it live** (`apps/runner/src/browser-watch.ts`, `packages/domain/src/workflows/browser.ts`). Whoever may
  open the run (`readableRun`, as `runs.stream`) may watch its Browser while its session runs; a Job never does. Watching
  follows that right, not the agent's permission on an action: the runner takes these screenshots itself, over the
  supervisor's own connection, outside the agent's calls, its transcript and the permission broker, and only while the
  agent's own calls left a browser open (it never opens one). A frame is the page's JPEG and its origin, never its path or
  query. It goes from the runner's connection to the people watching (`BrowserViews`) and nowhere else: no table, no
  Job attachment (`mcp-proxy` passes the marked screenshot through), no log, no span or metric attribute. Only frames
  from the runner the watch was sent to count. Each frame is checked before it goes: the person must still open the run, and a session that began
  before its conversation was last shared or stopped shows only to its person. With no frame coming, the view checks
  again every 5 seconds (`BROWSER_RECHECK_MS`). A runner sends frames for at most 60
  seconds after the server last asked.
- **A worker's session reaches its tools only through the CLI's own channel**
  (`apps/runner/src/sandbox/tools.ts`). The supervisor connects to every MCP server the session
  gets (the Job's `job`, and `job_tools` unless the Job is restricted, with the Job's token; runner tools through `mcp-proxy`) and
  offers them to Claude Code as in-process SDK servers, to Codex as dynamic tools. No process in
  the worker holds a tool's address, token or command. Each call is decided by the permission
  broker before the supervisor makes it: Claude Code's hooks, and for Codex the same decision as an
  MCP call's. Each start of the image checks its host: it uses gVisor
  when Docker has `runsc` and a probe runs under it, otherwise runc, where it runs only the
  sessions verified there (`apps/runner/src/sandbox/verified.ts`: Claude Code and restricted Jobs,
  never an ordinary Codex session, which is refused before its worker starts and never retried
  in bypass). Every launch names its runtime, so one that vanished fails instead of downgrading.
  A probe worker then checks the contract's host-dependent guarantees (non-root, no capability,
  read-only image, no runner config or Docker socket, no metadata directly or through its route,
  no host address: a refusal counts as the host answering, and the check fails unless the probe
  first tells both answers apart on this runtime, its route connecting and a closed port of it
  refusing; its targets are the host's addresses on port 22, loopback aside, so a host that drops
  that port silently while serving another isn't told apart: a listener of its own on the host
  can't be relied on where Docker's network isn't the machine's). Until it passes, the image starts nothing the server asks for, and its log
  names the failed checks; native plugin management stays refused in the image. The bare install (`install.sh`) keeps running sessions as the machine's user.
- **A conversation's files and transcript stay on the disk of its runner**, as of every Job there: whoever administers
  that machine can read them, private in Dispand or not. The transcript also holds what the session was given of its person's
  private memory, in its instructions or by `memory_read`. In the image, a session's worker mounts its own conversation's alone
  (`test/sandbox/two-conversations.test.ts`).
  On the bare install, every conversation's are in folders of one user. A Codex command there, approved or not, reads the machine but
  the CLIs' homes (below): another person's run folder, not their transcript. A command that someone allows in their own Claude
  Code session and, without being asked, any command of either CLI under `bypassPermissions` run as that user, so they can read
  both, with the private memory in the transcript. An organization that needs them kept from colleagues runs the image.
  A conversation that moves to another runner is sent there whole, and its copy on the former one stays.
  Its sharing dialog names every runner it ran on, one removed since too, and the next one when that is another (`workflows/conversation-runners.ts`). Nobody shares before
  they were told. A workflow's chat that had already moved before this was kept misses the runners it left then.
- **The runner's cleanup removes only run folders nobody used for `keepRunsDays` days** (`apps/runner/src/cleanup.ts`), a key of the
  machine's `config.json`, which the server can't change. Absent or 0, nothing is removed. Pairing never
  writes it, and pairing again keeps it (`pair.test.ts`, `main.test.ts`).
  A daily sweep may remove `<roots[0]>/runs/<runKey>`, that key's transcripts (`<roots[0]>/cli/<runKey>`) and its records in
  the runner's state (`sessions.json`, `usage/`, `last-use.json`), nothing else: not the transcripts a bare install's CLIs keep in their homes.
  A sweep that can't read `sessions.json` (which CLI sessions ran in each folder) removes nothing and logs why.
  What keeps it there: a name must be a run key (one segment), a file in `runs/` stays, and the first root, as it
  resolved when the runner started, `runs` and `cli` must be at their own real path, checked again before each removal; a link in them, or inside a run folder, is removed, never what it points to.
  Age counts from the last use the runner recorded, never from the dates of files in the folder, which an agent can write. A date counts
  only if it was written once a session, or a start that failed, had left the folder, with a clock not behind the newest time the runner has
  on record (with none, the newest modification time of its own state files, `usage/` too, read before the runner's first start rewrites one; a later start reads what the one before wrote). Any other last use is unknown, and a folder whose last use is unknown
  stays. A session's start saves a mark (in use, date unknown) that only such a date replaces, so a runner killed meanwhile, or an end that
  couldn't be saved, leaves the mark. A sweep dates a folder that is marked with no session in it, or has no date, as used now; with the clock
  behind, it leaves it unknown. The sweep at the runner's start removes nothing, and one that can't save `last-use.json` doesn't either.
  Three limits: a clock wrong but later than the newest time on record passes for right (far ahead, it makes folders look old, and once
  corrected nothing is dated until that time has passed); a resume refused because its use couldn't be saved is only known in
  memory: a runner restarted before another try counts from the use before it; and a runner killed during its first start, with no time
  on record and its clock behind, can on a later corrected start remove a folder used recently. A live or starting session's folder stays, and none
  starts, new or resumed, on a run key being removed, nor resumes in what a runner stopped partway left of it: its CLI sessions are forgotten, and that saved,
  before its files go. If that can't be saved, the folder stays. A session whose mark can't be saved doesn't start, new or resumed. A
  folder that fails is counted and the sweep goes on. Its log lines hold counts and bytes only, and nothing of it goes to Dispand
  (`cleanup.test.ts`). It can't see that a Job waits on a person: past the
  period, that Job's next step fails with `cannot-resume`. Nor does it see another runner's sessions: two of one user need a first root
  each.
- **A personal subscription is spent only on its subscriber's own work, checked at each use, and
  never enters a worker** (`apps/runner/src/subscriptions/`,
  `packages/domain/src/runners/grants.ts`). It must never happen that a subscription credential
  (login, refresh token, bearer, setup token, account id) reaches a worker, its environment, mounts or retained
  storage; that a model request goes out without a live grant checked at use; that someone else's
  work spends a subscription (their own work: a Job or chat they start by hand or from a page they have open, a
  workflow run they start themselves or from a page, the Jobs and runs of a trigger or schedule they own (a schedule,
  a table change, a poll item or a webhook, whoever or whatever sets it off) while it isn't kept on the workspace's
  model key, a workflow run one of these Jobs starts (recorded on the run as it is made), and a consult whose every
  Job up its chain is theirs, from one of these; read again at each use, `ownActor`); that anyone but the person
  themselves makes a trigger theirs or takes it off the workspace key; or that an action switches implicitly
  to another credential. What
  keeps it so: the person signs the CLI in on the supervisor, over SSH or the console, into a
  store only the supervisor reads (`dispand-runner sign-in`: Codex's own login, or a Claude
  `setup-token` token, from the supervisor's own `claude setup-token` on that terminal, read off its screen in
  memory with a config folder removed once it ends, or read from stdin or the environment, never argv); Dispand's web service never relays
  a sign-in link, code or token. Enrollment needs proof from both sides: the person starts it in
  Dispand and confirms its one-time challenge on that runner (`dispand-runner enroll`), binding
  person, workspace, runner and provider identity (for Claude Code, a digest of the sign-in's own
  random id: a setup token can't read its account, so a new sign-in is a new identity); a changed
  identity ends it. Only the enrolled
  person's own work on that runner (as above) is placed on their subscription, chosen once and
  never switched. A schedule (`triggers.owner_id`, `schedules.owner_id`) stays its owner's whoever edits it, its agent or
  its workflow's steps: we accept that others change what runs on your subscription without you being told, and the
  sheet names who changed it last. Its owner changes only by an explicit take-over, and it leaves the workspace's model
  key (`workspace_key`) only by its owner's choice; both are refused from every door (`ownershipAfter`) unless the
  caller is that person, a Job's call counting only as the person who approved its item (re-read in the write's
  transaction), never its own; a proposal to take someone else's schedule off the key is refused before anyone is asked, and its card shows what it runs on before and after; a schedule a Job makes with no approver starts on the key. Anyone who may edit it may
  put it on the key. Schedules that existed before this rule kept their owner and run on that owner's subscription,
  the ones an earlier check had kept off it included (we decided). Words someone else wrote thus run in the owner's Jobs; such a Job, like every trigger's Job and
  every scheduled or page-started workflow run, has its agent's rights only: its owner's manager role, private chats,
  private memory and files need a Job they started by hand (`personBehind` in `rpc/context.ts`, `workspace/access.ts`,
  `memory/read.ts`), and the owner's own share is their subscription, their Questions, and the consults their other
  unattended Jobs send that agent. Other people's schedules, a schedule on the key, triggers,
  events, polls, pages, other people's work, and the consults
  and workflow runs that aren't the person's own use the workspace's credential, and an action that can't use its subscription any more pauses, mid-turn too (its
  grant ended: it goes on only on a fresh grant, every check passing again), never moving to
  another credential. Each call its action makes is recorded with that subscriber and enrollment, and the plan
  windows its sessions see go to Dispand under that enrollment, for its subscriber alone ([Workspaces](workspaces.md)). At the limit that subscriber set on a window, new turns
  of their own work wait (`planLimit`, checked before each start, resume and message, never at a model request, so a
  turn under way isn't cut), on no other credential, until the window resets or the limit is raised or removed. Only
  they may let a Job or chat they started by hand go on past it (`jobs.continuePastPlanLimit`), when it or a consult whose
  chain goes up to it is held there, until the latest reset they wait for. The mark names the window and its reset, never
  the figures: a Job's other readers see it, a held consult's on the Job that asked too (`runs.access`). Each personal action
  gets a short grant and a fresh worker whose only model route is its grant's relay on the
  supervisor (no proxy, none of the runner's keys); a Claude Code worker holds only its grant's
  token as its OAuth bearer and the relay as its base URL. The relay sends only each CLI's model
  operation (Codex's `POST /responses`, Claude Code's `POST /v1/messages`), drops the worker's
  credential headers and attaches the credential only after
  Dispand checks the grant, the actor, the enrollment and the person's workspace access, read
  live, on each request, at renewal and before an answer, a message or a resume is delivered. A
  grant's end, a lost connection or its deadline closes the relay's streams; revocation also
  stops the worker and its whole process tree, and the next grant waits until the runtime
  confirms it gone. With the runner's `personalInternet` (off unless set), the CLI still runs in that
  worker, and the commands it runs go to a second worker of the same image beside it: Claude
  Code's shell commands, hooks and stdio MCP servers through its shell prefix, Codex's commands,
  file changes and plugins' stdio MCP servers through an exec server on stdio that listens on
  nothing, and its plugins' managed hooks through the same prefix as Claude Code's. That worker has the
  run folder as its only storage, the workspace sessions' route (the same tunnel and refusals) on
  a network of its own with no address where the relay is, and none of the first worker's
  variables that name its paths, its route or its grant. A stopped Claude Code command's process group ends,
  and every process still holding its run's variable (one that cleared it lasts until the session ends).
  When Codex drops a connection to its exec server, that server and every process under it end
  before the connection's place is free again; a
  process one of its commands left running on its own lasts until the session ends, as Codex's
  commands don't inherit the server's variable. If that cleanup fails (the runner logs it), the
  connection's place still frees, and what it didn't end, like a stopped command or hook whose
  cleanup failed, lasts until the session ends;
  the second worker goes with the first, whatever ends it. In the first, a login shell's startup
  files are empty and read-only, Claude Code loads only the settings the runner writes, and Codex
  never trusts the project. Its plugins' language servers and monitors, which the CLI would start in the first worker, are left out. Tested in
  [`split.test.ts`](../../apps/runner/test/sandbox/split.test.ts). An answer, whoever gave it, goes as an answer only to the worker that asked while its
  grant holds. Another person's to a request whose worker is gone is never delivered into a replacement,
  and the action stays paused. The subscriber's own goes to the step's next worker as words, as a
  workspace step's does after a lost session: words grant nothing, so that worker's permissions are its
  own and it asks under its own policy. When the lost worker had been given that answer, its words carry
  Dispand's fixed warning that it may already have run, never text an agent wrote. Dispand receives authorization metadata only, never
  model traffic or credentials. A credential the provider refuses is never retried in a loop:
  Codex's renewal gives up after 3 failures, Claude Code's token (no renewal) after the first 401,
  and either asks for one fresh sign-in. Personal mode runs only in the container runner under
  gVisor: the runner refuses a grant on runc or on the bare install, and enrolls nothing off gVisor. The
  bare install (`install.sh`) keeps today's behavior until it is retired in a later change: its
  machine's own CLI logins serve the workspace's Jobs on that machine, and it gets no personal mode.
- **A personal step whose enrollment ended moves only to its own subscriber's new enrollment of the same CLI on the same
  runner**, never to another person's, another runner's or the workspace's credential: by itself after a new sign-in,
  and only on that person's Continue after they stopped using it. Every check of a grant runs again as it goes on.
  [`personal-placement.test.ts`](../../packages/domain/src/engine/personal-placement.test.ts): "a paused personal chat never moves to another person's enrollment, another runner's, nor the workspace's credential";
  "after she stops using her subscription, enrolling again moves nothing until she continues it herself".
- **File tools read and write only inside the session folder (reads also inside the CLI's
  `plugins/cache`, `plugins/marketplaces` and `skills/`, and the session's own skill packages); Bash asks per command unless a saved rule allows it.** Reads: Read, Grep, Glob and NotebookRead
  are allowed only when every path they would touch (from their own fields, `~` expanded,
  real paths, a glob's fixed prefix included) is inside the session folder or the CLI user
  config dir's `plugins/cache`, `plugins/marketplaces` or `skills/` (plugins' code, never their
  `data/`, `store/` or lists), or the session's skill packages; anything else is denied, and an input the runner can't
  follow goes to the owner: a path that isn't canonical (surrounding whitespace, a control
  character, `~user`, `.`, `..` or empty segments) for reads and edits alike, braces, or `..`
  past a wildcard. Writes: in the session folder minus
  any `.claude/` and `.mcp.json` in it. Reads and edits go through one resolver
  (`TOOL_SHAPES`: each tool's path fields, `~` expanded, real paths); relative paths are taken
  against the CLI's own current directory as the hook reports it (plain and inside the session
  folder, else asked), and where it isn't known (`canUseTool`) a relative path is asked. LSP, which follows imports
  anywhere, always asks the owner. Every shell command or script (Bash, Monitor,
  PowerShell, Workflow) reaches the owner as a question outside `bypassPermissions`, unless a saved native allow rule matches (Protocol 21, below): the hook answers
  "ask" even where the CLI would auto-approve one (`cp` in acceptEdits). A PreToolUse hook (every tool call, every
  permission mode) denies, without asking, any Edit/Write/MultiEdit/NotebookEdit whose target's
  real path is outside the working directory, inside a `.claude/` or a `.mcp.json` at any depth,
  or inside where a symlink in those, or in the CLI's user settings files, hooks and
  `.claude.json`, leads (followed transitively); `canUseTool` and settings rules repeat it
  (`apps/runner/src/boundary.ts`). Both phases follow one ordered verdict (`toolVerdict` in
  `apps/runner/src/claude.ts`, its order pinned by `claude-verdict.test.ts` over every
  permission mode): only the CLI's directory, known to the hook and not to `canUseTool`,
  differs between them. No root or working directory may be or sit inside a
  `.claude`/`.mcp.json`, nor contain or sit inside the runner's config dir, the CLI's user
  config dir (`$CLAUDE_CONFIG_DIR` or `~/.claude`), `~/.claude.json` or Codex's home
  (`$CODEX_HOME` or `~/.codex`). For the machine's own Codex login, the runner reads its version
  (`codex --version`) and asks its `app-server` only whether it is signed in (`apps/runner/src/codex/`), and
  answers Codex's token-refresh and attestation requests with an error; a personal subscription's
  login is the supervisor's own store (above).
  **Codex sessions get the same boundary from Codex's own sandbox** (`apps/runner/src/codex/`),
  line by line: reads, `:workspace`'s read-everywhere minus every `machineConfigPaths` entry
  (as given, as its real path, and wherever a symlink inside it leads, followed transitively),
  denied outright, so a session reads neither the runner's
  token nor the CLIs' config or credentials. On macOS, outside a restricted Job, Codex's own `plugins/cache`, `plugins/marketplaces` and `skills/`
  in its home stay readable when they exist, for plugin code and skills (no credential or settings there). On Linux they are hidden with the rest of the
  home: Codex's sandbox there reopens nothing inside a hidden folder but what a session may write. So, on both, a plugin's skills granted to
  the agent are read from the runner's own copy, never from the one installed in that home (`nativeTwins` in `codex/skills.ts`, see `plugins.md`).
  (Claude's allowlist is narrower; Codex can't express one, and those paths are what its reads must never reach.) The sandbox is asked to hide only
  what it can mount over, or it fails the session: an entry inside another one is covered by the
  outer one; a socket or a device holds no config or credential and isn't listed; nor is
  anything inside Codex's own socket folder (`/tmp/codex-daemon-<uid>`, which Codex's home links
  into): Codex hides that folder itself, under an empty read-only one, so nothing can be mounted
  there (checked with a real session: it can't be listed or connected to); the Codex executable, which a running Codex links to from its home, isn't a secret and
  must stay runnable. With npm or mise, the `codex` the runner starts is a launcher of another file: that file is known
  by those links alone (`tmp/arg0*/*/codex-linux-sandbox`, `apply_patch` and `applypatch`), in the hidden homes
  themselves, and only an executable file named `codex` that no other link leads to counts; any other link in the home
  still hides where it leads. Codex's own installer puts the program
  inside its home, where the sandbox hides it. The home stays hidden whole, and sessions run a copy of that release
  (`codex/standalone.ts`), under the runner's state folder: only a release folder of that installer's layout is ever copied
  (it holds no credential), as files of their own (a hard link would be the hidden file itself), and every session's profile makes the folder
  of copies read-only. The runner doesn't start with its state folder (`$XDG_STATE_HOME/dispand-runner`) in a temporary folder (`/tmp`, or `TMPDIR`; `checkRoots`): sessions may write
  there, so they could move the folder itself, with the skills, plugins and copies the runner keeps in it.
  That check catches a mistake of the machine's owner, who chooses the folder: it compares where the folder is once its links are followed, when the
  config loads. Any other way a session could reach it is out of scope, and the owner's to avoid: a link on the way that lies in a temporary folder or a run
  folder, a link changed later, a temporary folder put inside the state folder. A command the owner approved outside the sandbox (below) can still write there, as it can to
  an npm, Homebrew or mise Codex, to Claude Code and to anything else the machine user owns: only a denied path resists it, and the sandbox
  must read this one to run it. We accept that for sessions already open; a copy that changed in any way since it was made
  runs no new session (checked right before it starts). An update of Codex gets a new copy at the next session, and the old one is removed with its last session;
  the runner removes what it left itself when it starts, never another runner's of the same user (`ownStateDir`). File changes are still refused against the whole list. The rest of the machine (other
  repositories, `~/.ssh`) stays readable to the commands that run: accepted, the price of Codex's own
  sandbox; writes, only the run folder, minus
  its `.codex`, `.agents`, `AGENTS.md` and `AGENTS.override.md` (read-only, as `.claude/` and
  `.mcp.json` are denied for Claude; opening a thread, Codex's own sandboxes can trip on each other's placeholder for a
  missing `AGENTS.md`, openai/codex#65781, and the runner then asks for the thread again, up to five times in all); skill packages, readable only. The sandbox applies to every
  command the owner hasn't approved. An approved command is approved as Claude's Bash is: Codex
  lets the agent ask for `require_escalated`, its approval request doesn't say so (so the runner
  can't refuse it alone), and Codex then runs it writing anywhere but the denied entries, which
  stay denied to reads and writes alike. The owner sees the command whole and decides; blocking
  escalation in Codex (`granular` with `sandbox_approval = false`) would also stop asking about
  commands at all, and those questions stay. The profile comes from the
  runner (`thread/start` config). A `sandbox_mode` in the user's `config.toml` makes Codex ignore it, so a thread that
  doesn't report the profile active is refused before any turn (`PROFILE_REFUSED`). Shell commands: approval policy
  `untrusted`, under which Codex asks about every command (it keeps no list of read-only ones, from 0.166 on), and the
  runner accepts one without the owner only when it prints the session's own skill files: `cat` of absolute paths, as is
  or through `/bin` or `/usr/bin`'s `sh`, `bash` or `zsh` with `-c` or `-lc`, in words no shell expands, each real path
  inside the session's skill packages (`printsSkillFiles` in `codex/session.ts`), as Claude Code's Read of a skill file
  runs unasked. An approval doesn't say whether the command leaves the sandbox, so that holds outside it too: it reads
  only those files, named inside the skill packages as written (no `.` or `..`) and once their links are followed, with the `cat` of the
  machine's `PATH` (a `PATH` naming a folder sessions write, such as `.`, is the machine owner's to avoid). Every other command asks the owner (unless a saved native allow rule matches), shown whole
  (input for a running terminal, `writeStdin`, and a command Codex doesn't name are declined
  without a question);
  "always allow" is Codex's per-session acceptance, never an execpolicy or network amendment
  (those persist). A second approval for one command (Codex's "retry without sandbox?"), any
  command asking for additional permissions and every `request_permissions` are declined without
  a question. File changes (applied by Codex itself) are
  declined without a question when any path, a move's target included, resolves (real path)
  outside the run folder, into its Codex config or instructions at any depth, or into a
  `machineConfigPaths` entry, or when the runner didn't see the change; the rest ask the owner
  one by one, unless a saved native allow rule matches. Codex questions with a secret are never asked; MCP elicitations are declined (but
  Codex's approval before an MCP tool call, below); a
  user `config.toml` never gains `projects.*.trust_level` from the runner. `bypassPermissions`
  (Codex's `:danger-full-access`) needs `allowBypass` on the bare install, as for Claude; the
  container runner allows it without, its worker container being the sandbox. Approval policy stays
  `untrusted`; the runner automatically approves native commands without additional permissions
  and file changes that pass its protected-path checks.
  **Commands the runner starts for a session's tools come only from its own config.** A runner
  tool is a name: the server sends `{ type: "runner", tool }`, and the runner starts the server
  its `config.json` names under `mcpServers` (command, args, env), or refuses the session before
  its folder or CLI exists; `hello` reports the names only, so the server never sees the
  commands or their `env` (keys stay on the machine), and `pair` and `install.sh --update` keep
  them. In a session, the CLI starts the runner's own MCP proxy (`dispand-runner mcp-proxy`,
  `mcp-proxy.ts`) in its place, and the proxy starts it from the home folder, for Claude Code and
  Codex alike, never the run folder, where the agent could write files its command loads
  (`.npmrc`, `package.json`), with the proxy's environment stripped of every `DISPAND_*`
  variable plus its own `env`: the Job's token never reaches it. The proxy relays every message
  as it came, but a `tools/call` result in a Job's session: its files (images, audio, embedded
  resources' blobs) go to Dispand's files endpoint and the result gets the text naming the Job's
  attachments in their place (see the files paragraph in [browser.md](browser.md)). The token reaches the proxy in its
  environment (for Codex, by name through `env_vars` from the app-server's environment, never in
  `thread/start`), as the Job server's bearer reaches the CLI.
  Listing a runner tool's actions (`tool.discover`) starts only such a server,
  with an MCP client's default environment plus its `env`, from the home folder, its stderr
  dropped, one listing per tool at a time, stopped after 30 s; its `env` values are redacted from
  what it lists before anything reads it, and an error carries the runner's own words, never the
  server's output. A poll's call (`tool.call`) runs outside any session and starts such a server
  the same way; the runner calls the action only if that server marks it read-only
  (`readOnlyHint`) and not open-world (`openWorldHint`; `marksReadOnly`) or the server's `pollable` in the runner's config names it (an empty list
  forbids polls), whatever the server asks, so a poll is never a way to make the machine act;
  no approval stands between a poll and its call, so two guards stand instead. A call whose
  arguments name a path sessions are kept from (the runner's config, the CLIs' homes and every
  link out of them, `codexDenied`; each string read every way a file reader might: as given,
  percent-decoded and as a file URL, from the home folder, `~` expanded; a `file:` string none of
  these readings turns into a path is refused) is refused before the server starts. And, since a path check can miss a
  spelling, every string value of the runner's and the CLIs' credential files (16 characters or
  more, read at each call) is redacted from every result by value, with the runner's token and
  the server's `env` values, keys inside items included; only each item's own keys and `type`
  are kept. Out of scope: other files on the machine a server installed with access to them can
  read (installing a filesystem server over the home folder, and marking its read action
  pollable or leaving it read-only, is the owner's choice); Claude Code's `settings.json` is
  among the redacted files, Codex's `config.toml` is not (it holds no credential by default). Dispand's HTTP servers (`job`, and `job_tools` unless the Job is restricted) are built by the runner from its
  own configured server address, with the Job's token as their bearer, never from a start
  (`withJobServer`), and are never written to the runner's state: Claude Code gets them through the SDK's control channel
  (`setMcpServers`), never on the CLI's command line, which other local users can read; Codex
  gets each header as a variable name (`env_http_headers`), the value only in the app-server's
  environment, never in `thread/start`, kept out of shells (`DISPAND_*`) and out of the
  stdio servers Codex starts (checked on Codex 0.167). A server that doesn't connect ends the
  session before its first turn, naming the server only (the CLI's message may quote a URL that
  holds a secret).
  Codex merges a session's server key by key into a same-named one of the user's `config.toml`
  (its headers, token variable or `enabled` would mix into ours), so a Codex session whose
  servers (`job`, `job_tools` or a runner tool's or plugin's) the user's config already names is refused before its
  thread starts (`mcpNameRefused`, checked through `config/read` on Codex 0.167). Claude Code's
  `setMcpServers` replaces a same-named user server for the session instead. The names
  `dispand`, `job` and `job_tools` are Dispand's alone, in a Job or not: a server Dispand didn't
  attach that takes one (the user's config, a native plugin's) ends the session before its first
  turn, in both CLIs (`reservedTaken`), so it never gets that name's exemptions.
  A pre-approved action (an agent's Run setting, a run's remembered allow, the Job's exemptions)
  holds only for the exact server it was granted on: Codex names a call's server apart, and
  Claude Code's `mcp__<server>__<tool>` is read by its first segment, so a session where another
  loaded server's tool names could read as a different server's (`ambiguousServer`) is stopped
  before its first turn. No server inherits another's grants through its name.
  Managed Job tools follow their per-agent Run / Ask settings in every permission mode,
  including `bypassPermissions`. Unasked actions proceed; other actions ask one call at a time,
  and remembering an approval changes that agent's permission. Other MCP tools ask outside
  bypass mode. On Claude Code the PreToolUse hook answers "ask" even where a settings rule
  would allow a managed Ask action. Codex servers use `default_tools_approval_mode: "prompt"`
  so read-only hints do not skip the broker; its approval elicitation
  (`codex_approval_kind: mcp_tool_call`) becomes a permission question, never Codex's
  "for the session" or "always". On the server, a runner tool
  is created or moved only to a server its runner reported, and an agent gets runner tools only
  on a CLI harness of that same runner, a skill's required tools included.
  Protocol 18 can carry disabled runner actions in the initial refs and `session.permissions`
  updates. Both harnesses refuse them before unasked grants, bypass, or owner approval, and
  recheck after awaiting an answer. Initial denials also go to Codex's `disabled_tools` and
  Claude's `disallowedTools`. Denials use each harness's native action names: raw on Codex,
  normalized on Claude. If two actions share a Claude alias, denying either blocks that alias.
  Live denials accumulate; a removed server is refused in full,
  and no later update restores it or clears a denial in that session. The server narrows each
  update the same way, against what the session last had (`step_runs.narrowed`), and writes it in
  the session's turn, after a start under way: an update read before a drop can't widen the
  session either (a disable undone before its narrowing read the session narrows nothing:
  `docs/security/agents.md`). A start carries its grants as they stand when it is numbered, its
  step locked (`numberStart`). A session's start goes only on the runner connection it was built
  for (`RunnerHub.readyConnection`): one built before a drop goes again under its number, built
  anew, never wider than what is stored for it. What only a start carries
  (native rules, the Job token, the HTTP tools' unasked list) applies from the session's next
  start. A preparing session
  applies these restrictions before rebuilding native MCP configuration. Re-enabling applies
  on the next session; calls already executing are not cancelled.
  **Out of scope:** plugin hooks and other user-config files linking into a session's working
  directory, and Bash (asked per command): the owner keeps their own configuration out of agent
  work folders. "Always allow" only adds rules
  to the running session (never to a settings file, never removing rules, adding directories
  or switching to bypass or auto), so an approval can't grant future permissions. Text from
  Dispand that contains `@` goes as written, so no `@file` mention is read before the
  permission checks. Text from Dispand
  (prompts, messages) can't run a built-in slash command such as `/config`: one that starts with `/` goes as written (`client_composed`) unless
  it names a skill or plugin/custom command the CLI reports as not built in. Every other
  permission prompt reaches the owner as a question, and the owner approves exactly what it
  shows: a tool input too large to show whole is denied to the agent, never shown cut. The runner's token sits in `config.json`, mode 0600, written once with the config; its
  model keys and the subscription logins stay with the supervisor, never in a session or a worker (above). AskUserQuestion questions or options
  that the cut to the protocol's limits makes identical are denied to the agent, never asked.

- **A session gets none of the CLI's own tools that reach the machine user's other sessions or their account.**
  Both CLIs offer more than the session's folder: the user's other sessions on this machine and others, cloud
  and scheduled agents, the account's connectors, publishing. On the bare install the CLI runs with that user's
  sign-in, so the runner turns these off for every session, whatever its mode or a saved rule.
  **Claude Code** gets a list of what is allowed (`tools`: `CLI_TOOLS` in `apps/runner/src/claude.ts`, which its
  subagents get too), so a tool a later version adds is off until someone adds it there; `toolVerdict` refuses any
  other name again at the call, and a subagent whose `isolation` isn't a worktree here. The CLI's settings drop the
  account's connectors (`disableClaudeAiConnectors`), Remote Control (`disableRemoteControl`) and messages from the
  user's other sessions (`crossSessionInbound: "refuse"`), and `--no-chrome` their browser, and the memory
  their other sessions may have written (`autoMemoryEnabled: false`). `SendMessage` and `Workflow` come only in a container worker's
  session that isn't personal or restricted (`WORKER_TOOLS`, `workerToolsOn`): the worker holds no other session for a
  message to reach, and its only way to the provider sends model calls alone, so a workflow's agent can't be sent to
  the cloud. A personal session keeps them off: its relay carries a person's subscription. Off on the bare install for
  good. `toolVerdict` takes a workflow from its `script` alone (never a saved one, a file or a resumed run), and asks the
  owner about each one in every mode, showing its script, unless the agent's `Workflow` CLI rule allows or denies it.
  A workflow's agents' calls go through the same checks as any other.
  The runner sets no number limit on a Job's subagents (its helpers): the Job's spending and time limits and its
  container's memory, CPU and process limits bound them. It lifts the CLIs' own defaults on how many run at once to 100
  (Codex's `agents.max_threads` and `max_concurrent_threads_per_session`, Claude Code's
  `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` in a container worker); how deep they nest stays the CLI's own.
  **Codex** takes no such list: `OUTSIDE` in `apps/runner/src/codex/config.ts` turns off its apps (the account's
  connectors, cloud automations and shared pages), the user's browser and desktop, and memories of other sessions. Its
  subagent tools see only the session's own thread tree, as many at once as the runner lets Codex (above); a restricted session has no subagents. In a worker, where the Job's tools are the
  session's dynamic tools, its subagents get them too (`HELPER_TOOLS`): each call goes through the same decision as the
  session's own, a call still waiting for the person is withdrawn when its subagent's turn ends, and `submit_outputs`,
  `ask` and `request_approval` stay the session's own (a subagent asking is told to ask its parent).
  On both CLIs, each call of a tool the session keeps is a step in its chat with the tool's name and what it was given
  (protocol 48): the command, the path, the query, a subagent's task, an MCP action's arguments, never what came back (an
  approval shows what it asks about). They are the conversation's content: whoever reads it reads them, and they never go
  to telemetry, Audit or logs. The tokens Dispand gave the session (its Job's, its grant's relay's) and the runner's own
  are replaced with `••••` wherever they appear in a call's arguments, before the event leaves the runner (`outgoing`
  in `apps/runner/src/sessions.ts`); the CLI itself still runs with them. A permission question showing one is never
  sent: masked, it would have its approver approve a call other than the one that runs, so the runner refuses the call
  itself and tells the agent why. Only those literal values count: an encoded copy, or a secret the machine's owner
  configured (a runner tool's env, the CLIs' own logins), shows as the agent wrote it. The agent's own words (its replies,
  the questions it asks) are never masked: they are the conversation as it wrote it.
  In `apps/runner/src/codex/session.ts`, `ITEM_TOOLS` lists every type of item Codex reports, with the name its step
  takes or that it has none (its reasoning), `itemArgs` what each one shows, and `SUBAGENT_CALLS` every call to a
  subagent. Codex reports nothing when a subagent's start is refused or its subagents are listed: those
  leave no step.
  In the container image the same holds, and the account is out of reach anyway: a worker's only way to the provider is
  a forwarder or relay that sends model calls alone (above), and its home is fresh.
  Tests: `claude-parts.test.ts` (the list and the settings), `claude-verdict.test.ts` ("a subagent (%s) runs inside the
  session…", "SendMessage and Workflow are off where the session has no workflows…", "in a container worker, a message
  to a helper goes as any call…", and the refused tools in every mode),
  `codex/config.test.ts` ("no session (%o) reaches the machine user's
  account, browser, desktop or other sessions", "a session (%o) lifts Codex's default number of helpers at once", "a session (%o) whose Job tools are its own gives
  them to its helpers"), `codex/session.test.ts` ("a helper's call to a runner tool is asked about and served…", "a helper's call
  still waiting for the person…"), and `codex/restricted-tools.test.ts`, which fails on a tool Codex offers
  that nobody has classified, and on a type of item or a subagent call missing from those two lists: in CI it runs on the
  Codex the runner's images install, signed out and signed in to a stand-in ChatGPT account. The account adds image
  generation: we decided an ordinary session keeps it, as one of Codex's own abilities on the account that already pays
  for the model; a restricted one doesn't get it.
  `test/oldest-clis.test.ts` covers the oldest version of each CLI the runner accepts, as a CLI ignores a setting it
  doesn't know: in CI it runs both signed in to a stand-in account with these features on, with and without what the
  runner turns off (Codex's apps and memories only: its browser and desktop tools come with its desktop app).
  **What this doesn't hold:** it limits the CLI's tools and the features named here, not the machine user's own CLI
  profile, which a session that isn't steered loads on the bare install ([runner.md](runner.md)): their MCP servers and
  plugins, one that drives a browser included (a call asks as any MCP call does, so not in bypass; Claude Code reads a server's resources
  without asking), the skills and plugins their account syncs, their subagent definitions with the memory or isolation
  those set, and the CLI's environment variables. And a shell command the owner approves (or bypass lets through) runs
  as the machine's user, so it can start the CLI itself.

- **Dispand's own connector stays out of every session.** A Dispand plugin or `/mcp` server added to the machine
  user would hand every Job there the person's grant. Both CLIs leave out: Dispand's own plugin (`dispand`), by name;
  any server named `dispand-connector`, configured or brought by a plugin; any configured server at the runner's own
  Dispand's `/mcp` or `/mcp/chatgpt`, whatever the host's case, an explicit default port, a trailing slash or a query
  (`isConnectorUrl` in `apps/runner/src/mcp.ts`); and a Codex plugin's server at that Dispand's origin.
  **Claude Code** gets them in its settings (`connectorOff` in `apps/runner/src/claude.ts`: `deniedMcpServers` by name,
  by address and as each plugin the user's settings enable brings it, `enabledPlugins` off for Dispand's), and a
  session whose CLI loads one anyway stops before its first turn, naming it.
  **Codex**, unsteered, turns off in the thread's config the configured servers and Dispand's plugin that its config
  names (`connectorOff` in `apps/runner/src/codex/session.ts`), lists the servers once the thread is open, and stops,
  naming what to remove, if one still runs: a plugin's server by name or at that Dispand's origin among them. Codex
  tells a plugin's server's origin only by reaching it, and a listing before the thread would do so without the
  thread's overrides (the account's apps included).
  A steered or restricted session loads none of the user's servers or
  plugins anyway. A connector under another name and at another address, or one to another install, isn't detected:
  the docs say not to add any Dispand connector to a runner's machine user.

- **A steered Job's session starts the strictest way the runner has** (protocol 46, `steered` on a
  start; `asRun` in `apps/runner/src/native-permissions.ts`). A Job is steered once it received outside
  text ([agents.md](agents.md)), and on a runner only a session started steered gets anything more
  from Dispand: the engine marks every start of a steered Job so and its step records it
  (`launchHere`); every answer and chat message, written one by one, is held for a session that
  wasn't (`owesSteeredStart`, read after the row it would write, so the mark written with that row
  is seen), which then waits for itself to end, is told to stop, and resumes its conversation in a
  steered start carrying what it was owed (`steerSession`, `resumeHere`); and the Job endpoint
  (`/mcp/job`, `/mcp/job/tools`, `/mcp/job/files`) refuses the Job's token while such a session
  could still present it (`jobOfToken`). One exception, a person's choice for an agent with `configure` ("Keep its own
  settings", [agents.md](agents.md)): while only consults' answers steered its Job, its sessions start and go on unsteered,
  in the harness's permission mode (`STEERED_SESSION_OWED`); switched off, or once other outside text reaches the Job, the
  rule above applies at the next write. A consult's answer its `ask` call waited for doesn't survive
  the switch as a tool result: the old session ends with the call open, and the answer goes in the
  resumed session's prompt as words, as a lost session's answers do. Both CLIs resume their own
  transcript in a new process, so nothing granted to the old session (Claude Code's session rules,
  Codex's `acceptForSession`) carries over; Codex resumes the same thread (`thread/resume`), whose
  dynamic tools are names only: each call reaches the new session's handler and its policy. The
  runner makes a steered start strict itself, whatever the start holds: the CLI's default mode (no
  bypass, edit-accepting or plan mode), no saved native rule but denials, no unasked action but the
  Job server's (which Dispand decides at each call), no native plugin and no Skillshare installation
  (its packages are written as files); Claude Code loads no user settings (`settingSources: []`,
  so neither their hooks, allow rules nor plugins) and only the servers the runner attaches
  (`strictMcpConfig`); Codex turns off the user's MCP servers, hooks, plugins and skill MCP
  installs (apps are off in every session), keeps `approvalPolicy: "untrusted"`, and doesn't start at all while its own command rules
  exist (`rules/*.rules` in its home, `/etc/codex/rules`, or on a bare runner a trusted project's
  `.codex/rules` in or above the run folder, a worker's in the run folder only: an allow rule there runs a command
  without an approval request, and no setting turns them off; checked with codex 0.175.0). No grant
  lasts the session: Allow always is offered as Allow and taken as Allow, nothing is offered to
  remember, and an MCP approval stays one call. Only the CLI's read-only calls run unasked (Claude
  Code's reads inside the file boundary, Codex's `cat` of the session's skill files); every other call reaches
  `canUseTool` or Codex's approval requests, and the owner. The server sends a steered start, or any
  answer from the other side of `configure`, only to a runner whose protocol, as it last said, is
  46 or later (`runnerTakesSteering`): a steered Job's session on an older one fails
  (`STEERED_ON_CLI`), and a Job with `configure` there keeps the same-side reach.

Protocol 20 carries an optional `remember: run | always` on permission answers. Runner MCP
action names in grant lists are bounded raw server-local names, including punctuation. The
runner constructs the fully qualified name and compares it literally; these strings never
become shell/file permission patterns. Server and runner share Claude's MCP name normalization.
If distinct raw actions share a Claude alias, startup grants require all those actions to be
allowed and the server offers no scoped answer for an ambiguous alias. Explicit denials still
win. A scoped answer can add only its question's MCP action to the current session's cache;
live permission updates remain intersection-only, and a revocation during an outstanding
question prevents a late positive answer from repopulating that cache.

The shared native CLI rule matcher parses only Dispand's
bounded rule subset; prefix matching rejects shell syntax, and exact commands match the entire
string. A match never overrides runner roots or denied settings files. Parsed rules must not be
passed to a native CLI's wildcard permission parser or written into its settings.

Saved native CLI rules live on the agent and are exposed only through owner-session list and
removal procedures, never through general agent responses or Job tools. Removing an entry is
serialized on the agent row. Removal affects the next session start or resume; running sessions
retain their permission snapshot. Rule content is never telemetry.

Protocol 21 accepts native allow/deny snapshots only on starts with a Job token. The server
and runner drop rules outside the supported CLI-specific subset. Claude denials win. Claude's
PreToolUse and canUseTool brokers enforce the boundary before a saved native grant; Codex
rejects extra sandbox permissions, repeated command requests and denied file paths before
accepting one. Native rules do not enter CLI settings, execpolicy or network amendments.
Codex runs a command its user's own execpolicy rules allow without calling the approval broker; native Codex deny
snapshots are therefore refused before execution. A scoped native denial stops its Codex
session. PreToolUse hooks fail open on errors/timeouts and cannot substitute for this refusal.
Permission questions carry only matching rule candidates; they grant no server authority by
themselves. Their metadata is shown whole or rejected, and an explicit scoped answer can
cache only that matching candidate in the current session. The server binds native candidates to the active Job
and its stored agent/CLI; workflow and cloud questions receive no native CLI scopes. Only
the owner can remember a decision, in the answer transaction. Codex exposes remembered Allow
only; Deny is single-call, enforced server-side as well as in the UI. This restriction reflects
the current integration and can be lifted once a reliable enforcement path exists. Run rules
remain isolated to that Job; future-run writes/removal lock the agent row. Starts/resumes merge
run and current agent rules, refusing excess denials instead of silently dropping them.
Pending allows are rechecked before caching; a removed saved grant becomes single-call.
The existing managed-tool approval path remains unchanged.
