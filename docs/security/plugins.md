# Plugin and skill authors, to the server and runners

- **Skill files never name a path outside their skill.** Every file of a skill package, made in
  the app or imported from a plugin, passes `isSafeRelativePath` (`packages/runner-protocol/src/paths.ts`)
  before it is stored: relative POSIX paths only, no `..`, `.` or empty segment, no `\`, NUL or
  other control character, and no `.claude` or `.mcp.json` segment (in any case), which the
  runner's boundary treats as the CLI's config. The runner checks every path with the same
  function again before it writes anything.
- **Skill files reach a session readable, never editable, and outside every work folder.** A
  runner gets a package from `GET /runner/packages/<id>?session=<session id>` with its own token, and only
  while a live session on that runner (the one it names: none named, none sent) holds it: the agent of that session's run enabled it, or the
  conversation's person invoked it there (`engine/tooling.ts` `sessionHolds`, the start's own read), checked at each
  fetch; 404 otherwise, and once that session has ended. No agent has to be configured on the runner: any runner that
  runs a session of an agent that enabled a skill may receive it, for that session only. A community
  package only for a session it names that was started steered ([agents](agents.md)). It fetches before
  making the run folder, over the server URL its config allows, with no redirects and a capped
  body. It writes only `<plugin>/.claude-plugin/plugin.json` (its own `{ "name" }`) and
  `<plugin>/skills/<path>`, never a package's hooks, commands or MCP servers. Every skill folder, and the
  folder of any `SKILL.md`, must be lowercase words joined by single hyphens (else the package is
  refused). Every `SKILL.md` (at
  any depth) is written with the runner's own frontmatter, holding only `name` (its folder) and
  `description` (`canonicalSkillMd` in `apps/runner/src/skills.ts`). No other key (hooks,
  allowed-tools, model...) reaches the CLI, however the original is written: what the runner
  can't read stays as body text under its frontmatter, which can't end early (the description is
  one line with no `---`). Every `@` in the file becomes `＠` (U+FF20), so no file mention is
  expanded outside the read checks, whatever surrounds it. Every Claude Code session runs
  with `disableSkillShellExecution`, so no skill or command runs a shell command as it loads. The files go under
  its state dir (`$XDG_STATE_HOME/dispand-runner`, else `~/.local/state/dispand-runner`,
  which may neither overlap a root nor the machine's config, nor be inside a temporary folder: checked when the
  config loads), in `runners/<hash of the config folder>/sessions/<hash of the session id>/plugins`: each runner of a
  user clears its own at start, never another's. Every file is created with `O_EXCL|O_NOFOLLOW`, then
  made 0444, and its folders 0555. Edits there are denied by the boundary (outside the working
  directory); reads are allowed. The SDK loads them with `skipMcpDiscovery`. They are written
  again at every start or resume and removed when the session ends and when the runner starts,
  so a changed copy never outlives its session. In the container image, the session's worker mounts
  that one folder read-only, at the same path, written before the worker starts: never the state
  dir, nor another session's folder, and the server names neither. The supervisor removes it once
  the runtime confirms the worker gone. Native installations (Skillshare) are the bare install's
  alone: in a worker every package is written as files, and no alias resolves to a native one.
- **Community skills come from the skill directory as third-party text: searched with a few
  keywords shown in the conversation, scanned, pinned, and steering.** The directory is a server setting
  (`DISPAND_SKILLS_DIRECTORY`): skills.sh when unset, off when set empty, an https address with no
  credentials otherwise, checked when the server starts. In production it is reached through the
  tools' fetch, which never connects to Dispand's own addresses, and no redirect is followed
  (`plugins/skills-directory.ts`). `skills_search` sends words outside without an approval, as we
  decided: an agent with `configure` calls it as any read, steered or not, and its words reach the
  directory before anyone reads them. We accept that, as the words are few, generic and shown: a
  query holds only letters, digits (any script, NFKC-normalized), plain spaces and a few ASCII
  signs, none invisible, and every word a call sends is in its row of the conversation
  (`trace`: its name, built from the queries as sent), which holds 200 characters, so a call with more is refused
  (`platform/skills-search.test.ts`). Opened, the row also shows what the call was given as the model wrote it
  (`args`, cut as every call's are): the name, not that, is what shows every word sent. Both are the conversation's content, never Audit, telemetry or logs, and retention clears them with the rest of it. That they are generic is the agent's instruction (the
  tool's description and the platform skill: words for kinds of work, never a name, a value or
  anything else from the conversation or the workspace), not a check. They go only to the
  directory the server names, read at each call; with it off, the call is refused before the Job
  is steered. Lookalike letters of different scripts (a Latin and a Cyrillic "a") are not told
  apart in the row: we accept that, as the words are the agent's own and short. The directory's answers are
  parsed to a fixed shape with capped sizes and a capped time; only skills on a GitHub repository
  (`owner/repo`) with at least 100 installs are kept, and a skill any scanner flags (a verdict
  other than a pass, or a medium or higher risk) is dropped, as is one whose audits can't be read:
  Stem never proposes it, though a person can still add its repository by hand. Nothing of a
  repository is read at search time: its commit, name and description come from
  `plugins_preview` once its marketplace is approved (`marketplaces_add`, a proposal item), and an
  install keeps that commit through the reviewed token. The audits are the directory's, for the
  skill by name as of the search: nothing ties them to the commit a later install pins (we
  decided so; the install pins that commit, and its card is where a person reviews it). A Job never gets a skill's files.
  Everything these tools return (`skills_search`, `plugins_discover`, `plugins_preview`,
  `marketplaces_add`) steers the Job that reads it ([agents](agents.md)): it asks before every
  change from then on, and a Job on a CLI harness is refused them. Its Audit row and telemetry
  count searches and results, never the words or what came back.
- **A community skill is marked at its source, and every Job of an agent carrying it is steered.**
  A search keeps what it read per workspace (`directory_skills`: each skill's
  repository by identity, name, page, installs, audits; `plugins/community.ts`). A repository is
  one however its address is spelled (`repositoryKey`: GitHub's `owner/repo` parsed as a Git fetch reads it: any case, port 443, with or
  without `.git`). An install whose marketplace or source is one of those repositories marks its skill package
  `community`, whoever proposed it; nothing in the install's input decides it, and an install by
  hand from another source isn't one. The mark is on the package, so it stays through updates and
  an uninstall that leaves the package to its owner; an update read from such a repository marks
  it too, and nothing unmarks it. The plugin carries the same mark (`plugins.community`, set by an
  install, an update or an approval of its native revision), as one with no skill imported has no
  package. The reviewed token binds the source address and every skill
  file's digest as well as the commit, so an entry pointed at another folder or mirror of the
  same commit is a new review. A session that gets such a package steers its
  Job before it starts ([agents](agents.md)); on a runner that can't start it steered, the step fails
  rather than start. The card of a proposed install shows, from the one read whose reviewed token
  the install carries: the Git address and commit (a GitHub tree link built from that address and
  commit, never from the repository's text), each picked skill's `license` as its `SKILL.md`
  states it, whether it holds scripts (by name or `#!` line), every file with its size and, when it
  is UTF-8, its text with NULs and invisible or direction-changing characters written out (`⟨U+202E⟩`),
  and the directory's installs and audits for the skill by that name in that very repository, as last read. That text is
  stored with the proposal: a skill too large for a proposal (64 KiB) can't be proposed, and a
  manager installs it by hand. The card's files never reach the Job: `plugins_preview` still gives
  it names, descriptions and the token only.
- **A community plugin's native version reaches no session.** It holds the plugin's skills whole, so
  an agent granted it is steered from its start, and a steered session loads no native plugin
  (`asRun`): its agents use the workspace copy of the plugin's skills and tools.
  `nativePluginForRunner` refuses its files whatever the digest, asked at each start even for a
  revision the supervisor keeps, and the session refused goes on in a steered start. What was
  already sent when the mark lands stays, as it was read before the mark: a session keeps the
  plugin it loaded, or was sent, until its next start, as for a community skill, and a native
  install under way on a CLI account completes. On the bare install, a plugin an earlier version
  installed in the CLI account before it was marked stays there, loaded by every unsteered session
  of that CLI and no steered one, until someone removes it on that machine: Dispand uninstalls
  nothing by itself. The grant and the install screen say so.
- **Dispand installs no plugin in a runner's CLI account.** A CLI session loads the plugins its
  agent is granted, for that session (below). The server sends no native plugin request
  (`plugin.request`) any more, and the container image answers one with an error
  (`NO_NATIVE_INSTALL`), before and after its self-test. On the bare install, what an earlier
  version installed with Skillshare stays until someone removes it on that machine: Dispand removes
  nothing there by itself. At each start and resume the runner omits a workspace package only for a
  binding installed, enabled, free of pending operations or changed context on that session's
  harness, whose source key matches its workspace entry (repository URL, resolved commit and entry,
  or a standalone package's content digest); anything else keeps the stripped workspace copy. A
  Codex session always keeps it: its sandbox hides Codex's home, so it couldn't read the installed
  one's files. The installed plugin still loads, with its hooks, commands and servers, but each of
  its skills the session holds a copy of is turned off for that thread (`nativeTwins` in
  `codex/skills.ts`), so the agent is told of one skill, the one it can read. A skill the machine's
  owner turned off in Codex is off with its copy (`skillsOff`), in a steered session too, unless the
  native inventory is unavailable: the runner can't tell whose copy it is then. Skillshare's config,
  data and state directories stay excluded from roots and session access, and the server cannot
  set its commands or account config paths.
- **In the container runner, a native plugin runs in a conversation only when its agent holds a
  grant for it.** A workspace manager grants an agent native plugins (`agents.setNativePlugins`),
  never a member or a Job, even an approved one's, and each grant is an Audit row (ids and a
  count). Grants are separate from skill packages, and are read at each start and resume
  (`engine/tooling.ts`): a restricted Job gets none, and a plugin removed from the workspace takes
  its grants with it. A start names each granted plugin by the digest of its native revision:
  the whole plugin as an install or update read it (`plugin_native_files`), moved only by a
  person with the manager role or by a Job's proposal item a person approved (`movesNativePin`):
  a Job's own install or update never moves it, whatever its person's role; a plugin with no
  revision kept (too large, or imported before revisions were kept) is left out. The pin moves
  only after a screen that showed what the revision runs natively (`plugins/native-code.ts`): the
  install, update and approve-native screens, and a Job's proposal item that installs a plugin
  (the install's token covers the revision it showed), list its hooks (each with what it runs or
  sends: a command with its arguments, a URL with its header and environment names, a prompt, an
  MCP tool call; a form no CLI reads is shown as such, by its type and key names, never left out;
  masked are only the slots credentials go in: header values, a URL's user,
  password and query values; the rest is shown whole, as a script's text is), its servers (a stdio
  server's launch with its environment as the plugin's author wrote it, `NAME=value`, a long value cut with its length, since a value can change what runs and is the plugin's, not the workspace's; one reached by URL by its address, its
  headers' names and the command that makes them, `headersHelper`), its language servers (launch, the
  file types each starts for, its environment as written and its options' names), its monitors (shell command, when it
  starts), every file of `bin/` as a command the agent can run by its name, and the files they run, and an update or approval shows them
  against the pinned revision with every other changed file (markdown no hook or server names by
  path only, since its text is on the screen's other sections). Any change to the native revision
  makes an update stop on its screen, and the screen's token covers the whole revision, so one
  that moved since is refused. A revision pinned before the screen listed all of this stays pinned without a new
  approval; its next update or native approval shows the full listing. A runner gets
  a revision's files (`GET /runner/native-plugins/<plugin id>?digest=`) only while a live session
  on that runner holds it: the agent of that session's run is granted the plugin, in the plugin's workspace,
  and that digest is still the pinned one (`sessionHolds`), checked at each request; 404 once the session has
  ended. Where it may go follows the sessions; who moves the pin does not change. Approving a native revision reads
  the plugin at its installed commit, under today's listing, whether the listing moved past it or not. The supervisor keeps a revision under
  its own state folder's `native-plugins/<digest>` only after checking its files against the digest the start
  named (caps, safe paths, then the digest), written whole and read-only. Its safe paths are a skill
  package's, plus the plugin root's own `.mcp.json` (`isNativePluginPath`): a native revision is
  only ever the plugin's own read-only folder, never a workspace's; the store is cleared at
  each start. A worker mounts its conversation's plugins read-only at `/run/plugins/<plugin id>`,
  and nothing else of the store (`sandbox/native-plugins.ts`). A start names each plugin's
  servers Dispand manages as tools (protocol 39, `managedServers`): at each start the supervisor
  derives, from the unmodified stored files, the session's own read-only view of the plugin with
  those servers' declarations left out (`.mcp.json`, `mcp.json`, a manifest's `mcpServers` and the
  files it names), and a manifest references only files the filter wrote, whether or not a server is
  managed: a reference to anything else (a URL, an MCP bundle) is dropped, with the bundle. The view
  keeps only the parts the screen shows, or that load nothing, classed once for both sides in the
  runner protocol (`plugin-parts.ts`, `onlyShownParts`): any other manifest key (settings,
  `experimental`, output styles, themes, workflows, channels, dependencies...) and the files a CLI
  reads by convention for those (`settings.json`, `.app.json`, `output-styles/`, `themes/`,
  `workflows/`, `hljs/`) never reach a CLI, and a manifest that isn't a JSON object is dropped whole.
  The plugin review reads every manifest file the CLIs read, from one list (`PLUGIN_MANIFESTS` in
  `plugin-parts.ts`: `.codex-plugin/`, `.claude-plugin/` and `.cursor-plugin/plugin.json`, and the root
  `plugin.json`), which the screen and every filter of the view use, all of a plugin's manifests at once; a
  `.<name>-plugin/` folder whose manifest isn't on it is left out of the view (only its `plugin.json`
  when a listed manifest names a file in it), so a CLI that reads another manifest later finds none.
  A workspace copy carries with a native pin the manifest files its review read (`native.manifests`, archive
  format 3): on loading, a pin whose native files, read again, hold a listed manifest it doesn't name is approved
  again (`imports/write.ts`, tests "a native pin whose files hold a listed manifest…" in `imports/run.test.ts`).
  A test holds what each pinned CLI reads from a plugin against that table, so a CLI update that
  reads a new part fails until it is classed. A language-server or monitor declaration of a shape
  the screen doesn't read is dropped whole (`withReadableLaunches`). A start names native plugins only to a runner that builds this view (protocol 71, `NATIVE_VIEW_PROTOCOL`): an older one gets none, so its sessions run without them until it is updated. The managed-server filter is a first
  layer; the guarantee is the check at use (`managedLoaded`): once a CLI has started a session
  (Claude Code's `mcpServerStatus` over the SDK's control channel, Codex's `mcpServerStatus/list`, before its first turn), a server
  it reports loaded from a native plugin that is one of that plugin's managed servers stops the
  session before any turn, so only the relayed copy of such a server is ever used. Codex's copy,
  with its paths filled in, is held to the store's own size cap. The view also leaves out every hook that
  could answer for a permission (`PreToolUse`, `PermissionRequest`, in any case, wherever the
  plugin declares hooks), and drops whole a hooks declaration of a shape it doesn't read for sure:
  a plugin's hooks run in the worker, but never decide a permission, which stays the broker's.
  Every markdown file of the view keeps only the frontmatter that grants nothing (`name`,
  `description`, `argument-hint`), its body as it is, and one whose frontmatter can't be read is
  dropped: a plugin's skills, commands and agents never pre-approve a tool (`allowed-tools`),
  declare hooks or pick a model or a permission mode. A plugin's own MCP tools ask the owner
  whatever the plugin says of them (`readOnlyHint` or any other annotation): Claude Code through
  Dispand's hook, which answers `ask` for every MCP tool not of the agent's or the Job's servers;
  Codex, which runs a tool labelled read-only unasked otherwise, through the thread's own config
  the supervisor sets (`plugins.<plugin>.mcp_servers.<server>.default_tools_approval_mode =
  "prompt"`), with Codex's copy of each server declaration reduced to how it starts, so no
  approval setting of the plugin's overrides it. Claude Code loads each view
  whole through the Agent SDK's per-session plugins. Codex installs each view, before the first
  turn, from a marketplace the supervisor writes read-only beside them (`codexMarketplace` in
  `sandbox/native-plugins.ts`; the install is in `codex/native-plugins.ts`). Codex runs no hook from that install or from its home: the
  supervisor writes the conversation's Codex requirements (`managedRequirements`, written by `installNativePlugins` in `codex/native-plugins.ts`), mounted
  read-only as Codex's system configuration (`/etc/codex/requirements.toml`), which allow managed
  hooks only and list exactly the plugins' command hooks, never one of an event that can answer
  for a permission (`PermissionRequest`, `PreToolUse`): approving the CLI's actions stays the
  permission broker's alone. Hook trust never comes from the worker's writable Codex home, so a
  hook or a trusted hash a command writes there runs nowhere (checked with Codex 0.169). Codex's marketplace names the plugin after the
  manifest Codex itself takes, in its order (a root `plugin.json` with its `$schema`, then the listed ones). In Codex's copy, `${CLAUDE_PLUGIN_ROOT}` and
  `${CLAUDE_PROJECT_DIR}` in its server and hook declarations become the plugin's read-only mount
  and the session's folder (Codex doesn't expand them); `${CLAUDE_PLUGIN_DATA}` stays literal.
  Claude-format agents (`agents/*.md`) don't run on Codex. A restricted
  session gets no plugin on either CLI. In the image the grant alone is enough, with
  no local opt-in: the plugin's hooks and servers run inside the conversation's worker, which
  holds none of the runner's credentials, tools or other conversations. On the bare install, Dispand installs a
  native plugin only where the runner's own config opted in to native plugins (a plugin the
  machine user's own CLI profile already enables is that profile's); the
  record below governs a plugin's stdio server delivered as a runner tool.
- **A runner runs a plugin's stdio server only when its own record matches.** `allowedPlugins` in the
  runner's config, written on the machine only (`dispand-runner allow-plugin`, or by hand) and
  out of the server's reach like `mcpServers`, holds per plugin name the content digest and the
  launch entry. `allow-plugin` doesn't take the tool's page on trust: it fetches the files over
  the runner's token, refuses another name or a digest other than the one typed, shows the entry
  and writes only after a typed yes. Before a launch, `pluginLaunch`
  (`apps/runner/src/plugin-servers.ts`) recomputes the digest over the files it was given and
  canonicalizes the entry it was sent; with no record of that name, or a digest or entry other
  than the record's, it refuses before writing anything, so a label from the server proves
  nothing. It then writes the files read-only outside every root and the machine's config,
  runs a `./` command only when its real path is a file inside the plugin, keeps `cwd` inside the
  plugin or its data folder, and expands only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`, once, in
  `args`, `env` values and `cwd`. The record proves the plugin's files and its command line, not
  what that command downloads when it runs (`npx some-package`): `allow-plugin` says so whenever
  the command isn't a file of the plugin, and so does the tool's page. Dispand delivers such a
  server as a runner tool (protocol 30): a `plugin` reference (tool id, plugin name, digest,
  entry) in a session start, `tool.discover` or a poll's `tool.call`. The runner checks the
  reference against its record first, then launches the folder it already wrote for that digest
  (named by the digest it computed over what it wrote) or fetches the files
  (`GET /runner/plugins/<tool id>`, its own token, a plugin runner tool on that runner only, no
  redirect, 16 MiB) and recomputes their digest. A session's CLI starts it behind the runner's
  MCP proxy, as any runner tool; a poll calls only what its server marks read-only and not open-world, and paths in
  a poll's arguments are resolved from the plugin's working directory for the runner's guard.
  The same server on another runner is another tool (`<name> (<runner>)`, once per runner: `addRunnerServer`), with
  its own permissions, limits and listing: on another machine it may act with other keys and list other actions, so
  nothing a person allowed for one runner's copy applies to another's.
  An agent on Match tags may hold one copy per runner: it is matched only on a harness whose runner has a copy of
  each of its runner tools (`missingOn` in `models/resolve.ts`), and its session there gets that runner's copies only;
  a permission question from that session can offer to remember an answer only for those (`offerForQuestion`).
- **A plugin's server gets only the Job files the agent passes it.** In a Job's session, the proxy (`file-args.ts`)
  takes each argument of a plugin tool's call that is exactly `file:` and an attachment id (`file:att_…`, at most 20 a
  call; the agent marks it, so a bare id it passes as a reference is never taken for the file's content) and
  fetches that file with the Job's token (`GET /mcp/job/files/<id>`, `platform/job-file-give.ts`): only a file the
  Job may read now (`readableFiles`), for a Job allowed `files_read`, else 404 as for an id that names nothing; each
  file served is the Audit row of a `files_read` call, its id and size only. The proxy caps it at 10 MiB as it streams,
  makes its name safe (no path, control character or leading dot) and writes it, read-only, in a folder of that call's
  own inside the plugin's inbox, which its worker mounts read-only; the argument becomes its path. The folder is
  removed once the call is answered, cut at its limit or cancelled, or the proxy ends. A file it can't fetch answers the call with
  why, and the plugin isn't called. The machine's own servers get their arguments as sent. On the bare install the
  copy goes in the system's temporary folder, owner-only, which the plugin, running as the runner's user, could read
  anyway.
- **A file a plugin returns by link is read only from its outbox.** In a worker, a plugin's server gets an outbox
  (`PLUGIN_OUT`): a folder the supervisor makes beside the worker's others and mounts writable at the same path, so
  the server can't move it or put a link in its place. A `resource_link` whose `file://` address is directly in it is
  read by the proxy (`out-files.ts`), opened without following a link and only as a regular file, at most 10 MiB and
  one byte, then sent to Dispand as the result's other files are (`JOB_FILES_PATH`, the same limits, kept or refused
  whole, an untrusted file) and removed. A file in a sub-folder, a link, or any other address goes through untouched.
  The outbox goes with the worker. The bare install has none: the plugin returns embedded resources.
- **Workspace plugin imports bring files, never code that runs.** Marketplaces and plugins are fetched with
  `fetchGit` (`packages/domain/src/plugins/git.ts`): `https://` only (no credentials in the URL;
  `file://` only in a development build with `DISPAND_GIT_FILE_URLS=1`, for e2e fixtures),
  redirects not followed, no prompts, hooks, submodules, LFS or system and user git config,
  60 s and 200 MiB on disk at most (a limit kills git's whole process group), into a temp folder removed afterwards. Reading
  it is bounded too, since the server has one event loop for everyone: a frontmatter is parsed only up to 8 KiB, and one
  read's frontmatters (a plugin's skills and agents, a package's skills) up to 128 KiB together; the regular expressions
  run on its text are linear (`parse-time.test.ts`). A plugin in the
  Agent Plugins layout (a root `plugin.json`) is read with that standard's rules. A schema-less root object may use the Claude loader when a named Claude manifest exists; explicit schemas never fall back. Both loaders run under the same
  limits: its `$schema` ids are known, never fetched; a linked `plugin.json` rejects it; its
  stdio servers are read (a `./` command and `cwd` that stay inside the plugin, or a `cwd` in
  its data folder). Dispand runs none of a plugin's commands itself; it keeps a standard plugin's
  files when it has a stdio server (`plugin_files`, at most 500 files and 11 MiB, so their base64 fits the runner's 16 MiB response cap; a larger
  plugin installs keeping none, and its stdio servers can't be added; links, `.git` and paths a
  runner can't write left out and listed), and a runner runs such a
  server only as the paragraph above says. A plugin in the Claude layout keeps none: its stdio
  servers are added from a runner's own `mcpServers`, as today. Its `com.dispand`
  definitions (tables, agents, triggers) are data and grant nothing: install only stores them,
  each read as a regular file within the same budget and checked alone. What is made from one is
  made by the procedure a direct call uses, by a manager or through an approved proposal, with
  that procedure's checks. A manager's setup (`plugins.setUp`) makes the items a proposal would
  list, each through its procedure with that manager's own session, and binds to what an earlier
  setup made only by the id it recorded, never to a table by its name. An agent made from a
  definition is the plugin's element, made by `agents.create` with the bundles, tables and
  self-learning the owner reads in the item, so its consults pass the same pair check as any
  agent's. That a row is a plugin's is set only by the server (`context.pluginElement`, which no
  request input reaches); an update shows, before applying, every change that
  gives an agent more or moves a tool's calls, every change of what an agent is told, and every
  field of the owner's the plugin changed; it applies only what was shown (`reviewed`), through
  each element's own procedure, and never replaces an overridden field unasked. An agent made
  from a plugin's template has no overrides: it follows the template, and an update writes to its
  lists (skills, tools, consults, bundles, tables) only what the template changed between the
  installed version and the new one (`followed`), so what its owner gave or took away of their own
  stays so; a table its template gave is kept by the template's name for it
  (`agent_tables.template_name`), so a rename by the owner neither loses it nor lets a new table of
  the old name take its place. A tool it gives
  an existing agent starts with every action on Ask, whatever its server calls read-only. What a
  new version adds is made by no update: only by a setup, whose items show each grant. A plugin's HTTP server becomes a tool only through `plugins.addServer` (or its setup
  item), with no credentials and only at the URL and transport the owner reviewed in the item; a
  stdio server only as a runner tool on one of the workspace's runners, with the digest the manager
  reviewed in the item, and it runs nothing until that machine's record allows it. Links are checked out
  as plain files (`core.symlinks=false`), then removed from the checkout and listed as not
  imported: nothing is ever written or read through one, and a file name that isn't UTF-8 refuses
  the fetch. Every file is read with `lstat`, any other non-regular file is skipped, and a plugin or skill folder whose real path leaves the
  repository is refused. An install imports only the components the manager ticks: skills, each
  through `validatePackage` (so `isSafeRelativePath`); agents, as a system prompt on the harness
  the owner picks (the agent file's `tools` and `model` are ignored); and HTTP MCP servers, as
  HTTP tools. An imported tool is the plugin's element: an owner's change of one of its
  fields is an override made by the element's own procedure, with its checks, and an update of
  the plugin never replaces an overridden field. An agent made from a plugin's template is the
  plugin's too, but locked rather than overridden: its instructions and the skills the plugin
  brings are written only by the plugin's own update (`context.pluginUpstream`, which only the
  server sets and no request input reaches); `agents.update` refuses any other change to them. Its
  owner writes their own **additional instructions** (`agents.extra_instructions`), which the agent
  reads after the plugin's, under their own heading, and counted with them in the length limit.
  `agents.unlink` (any member who can open the agent; a Job only by proposing it) joins the two into the agent's own instructions
  and ends the link for good; keeping an agent when its plugin or template goes does the same, as a
  stated choice of the uninstall or update, and a write an update planned for an agent unlinked
  since is refused. A reset to the plugin's value goes through that
  same procedure, so a tool sent to another origin, by an override or by a reset, loses its saved
  headers and sign-in. An uninstall applies only what its preview showed (`reviewed`) and the
  choices the owner made, checked as a whole on the server: nothing a kept element uses is
  removed without a stated choice, and both refuse a Job, and the uninstall needs a manager. A file of a
  plugin's skill a member writes goes through `validatePackage`
  with the whole package, as an upload does: no path leaves the package, and the caps hold. A server is unticked until the owner ticks it with its URL shown, and is imported
  only as reviewed (its definitions at that commit, marketplace manifest included, else
  `CONFLICT`). Its `${VAR}` placeholders are filled from the owner's settings at install, then
  each header is sealed, and so is the whole URL when it holds one (shown as its template). A
  URL setting may fill only the path or query (never the scheme, user, host or port, which a URL
  rewrites) and hold only letters, digits and `. _ ~ -`, so the server sees it exactly as typed
  and it is redacted from what the server sends back like a header value. Settings elsewhere in
  a URL are out of scope: such a server is refused. Every insert path checks a tool against the
  same rules as the form (`insertTool`). A workspace import makes no skill, agent or tool from
  hooks, commands or `bin/`, and lists them as not imported; they run only as a native plugin, as above. A
  plugin's foreign keys never cascade into the owner's data. The owner's explicit removal
  checklist can delete only packages, tools and agents currently owned by that plugin. Selected
  skills and tools are unlinked from kept agents and skill requirements; workflow tool references
  still block deletion. Stem's and workflow agents' guards remain enforced, and selected agents
  go through `Engine.deleteAgents` so their Jobs and history remain. Unticked components are
  detached and kept. Native removals use the runner's reviewed, account-scoped lifecycle before
  workspace removal; partial native success is shown and never retried automatically. Generated
  plugins do not own their listed business data, which removal keeps. Older calls without a
  checklist keep agents/tools and delete only unused packages. No foreign key to `plugins` cascades to
  the owner's data (`db/cascades.test.ts`). Updating a plugin moves its tools to a new
  URL only within the same origin, so saved headers never go
  to a host the owner didn't pick. Reading a plugin has one budget that every listing, read, MCP server and not-imported note
  is charged to (20,000 items, 64 MiB read; at most 200 skills, 100 MCP servers and 100 agents),
  so no shape of repository or manifest makes it do more. A plugin's skill package changes only file by file, as an override its updates keep. Errors name what failed
  in a few words, never git's output.
- **Skill sites are read over https only.** A `.well-known` skill site's index and files are
  fetched with no credentials, redirects followed only to the same origin, within 1 MiB for the
  index, 2 MiB per file and 32 MiB and 60 s per read. A skill whose name isn't a skill name, or
  whose files include a path `isSafeRelativePath` refuses, is listed as not imported, and its
  files are never requested. Every other skill goes through `validatePackage`.
- **With plugin scans, a write stores only content whose own scan it accepted; a scan grants
  nothing.** An install may give `buildApp` a `pluginScans` option (`plugins/scans.ts`) that tells
  what a read of a plugin's content was found to do. Without it nothing is asked or checked. With
  it, a scan is of a content digest (`readDigest`: the contents as merged with the listing, the
  stdio files and the native files, by path and hash; never the address or commit), and only the
  server's own read gives one: no client sends files or a digest. `install`, `update` (one with
  nothing to review included) and `approveNative` each compute the digest of the one read they
  store, not the preview's, and `checkScan` (`plugins/scan-check.ts`) refuses it unless the write
  names the scan shown and that scan is still the digest's, or a person chose `unscanned` while the
  digest has no finished scan or one of notes at most. A Job's write never carries `unscanned`
  and needs a finished scan; a scan found malicious is refused to everyone. What a Job reads of a
  scan is its verdict and its findings' kinds, severities and places, never a quoted line
  (`forJob`); an open card reads a digest's scan again with `plugins.scanOf`, which asks for
  nothing and gives a Job the same view. The card shows finding kinds from a fixed list,
  translated in the app, and the quoted line as code: no sentence a scanner wrote. A Job's proposed
  install carries its digest and that Job's view of the scan; the card reads it again for the person,
  and Approve stays off until it is finished. That is a convenience: the write's own check is what
  holds. Discover marks an entry the option says is blocked, which only spares the person a sheet that
  can't install it. Approvals, the runner's sandbox and community steering apply whatever a scan says.
- **A client never chooses the commit a plugin is read at.** With plugin scans, a preview whose
  read has no finished scan may offer the entry's latest scanned version (never when the newest
  is malicious, never for a skill site), and `preview`, `install`, `updatePreview` and `update` take
  its `sha`. Each read checks it again against `latestScanned` (`atCommit` in
  `plugins/scan-check.ts`), else `CONFLICT`; without the option a `sha` is always refused. The option's
  `latestScanned` gives none while the entry's newest seen commit is malicious, so a read at a commit
  offered before is refused then too. For an
  update, the offered commit must also have been first seen after the installed one and descend from
  it (`isDescendant`, within 500 commits): nothing goes back or onto another line. The read at that
  commit is under today's listing and checked on its own digest like any other: content that reads
  differently from what was scanned is unscanned. Its scan is asked as not listed, so a commit a
  client named never becomes a marketplace's listed version.
- **An update by itself moves only what needs no decision, as the manager who turned it on.** A
  manager may set an installed plugin to update by itself, off by default (`setAutoUpdate`, a
  person's own act: never a Job). It is refused for a skill site or a generated plugin and, with
  plugin scans, while the installed version has no finished scan or one found malicious. The
  server's hourly sweep (`followPlugins`, `plugins/follow.ts`) looks at each installed plugin at most
  once a day: it syncs its marketplace, records the version a person would update to
  (`plugins.available_sha`), and moves those set to update by themselves. Each move
  (`quietUpdate`, `plugins/auto-update.ts`) runs as that manager through `updatePreview` and
  `update` themselves, under the server-owned `autoUpdate` identity (`rpc/context.ts`): no session,
  the workspace given by the server, the person's role read live at each call, and `notJob`
  refuses it, so it reaches nothing a person's own session alone may do. A manager who no longer
  manages the workspace turns it off (`plugin.autoOff`). The update applies only while, under the
  plugin's lock, it is still on as that manager and the installed content is the one its scan was
  compared with. It moves only to the commit offered as the
  latest scanned version after the installed one (checked again at use as above), with the preview's
  token and its digest's scan, and only when that preview has no conflict with the workspace's
  edits, no addition, removal, widening or table change, no change of an agent's or a trigger's
  instructions, and a finished scan no worse than the installed one's (`worse`: malware, more
  findings of any kind and severity, a file the model didn't read, or a file not scanned whose
  bytes are new). Skill text, silent changes and the native revision move without anyone reading
  them: that is what turning it on accepts. It moves an approved native revision, never pins one
  where none is approved (`updateMovesNativePin`, test "quietUpdate moves an approved native
  revision, but never pins one where none is approved"). Without plugin scans it follows the commit its
  marketplace lists, which nobody checked (the switch says so): only one built on the installed
  commit (`isDescendant`), and the update applies only that commit, the one its preview read. The
  same rules hold, but anything that runs on runners waits for a manager: a native revision that
  changes more than markdown no hook or server names (hooks included), a stdio server's files, or a
  server's definition. The native approval stays the gate there: such a move never moves the native
  revision (`movesNativePin`), so a markdown file a hook reads runs as approved until a manager
  approves the new one. Only skill text and silent changes move. Each move is a `plugin.autoUpdated` row.

Native installation identity records the resolved Git root, and a subdirectory plugin's folder, at
import and update. An import made before that must be updated before a native install. An explicit native-install intent requires the
preview review token even when workspace components are also selected. Codex's local plugin
cache, marketplace code and skills directories are readable in its sandbox; its parent config
directory, settings and credentials remain denied, and native code is never writable by the session.
