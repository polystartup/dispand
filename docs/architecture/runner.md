# The runner

- **The runner:** a Node service run as the machine's user by the systemd user unit
  `dispand-runner.service`. `Connection` dials `/runner/ws` and pings it every 25 s (WebSocket
  ping frames, which `ws` answers on the hub; neither side takes them for protocol messages),
  ending a connection that read nothing since the last ping (part of a frame counts: a big one
  holds the pong up behind it). A frame the runner sends holds the pong up as well, and its
  upload can't be seen: one up to 1 MiB must reach the hub within 25 to 50 s (about 21 to
  42 KB/s), or the connection is ended; an event that big, resent first, then ends each
  connection the same way while the link stays that slow. It dials again after a random wait up
  to 1 s, doubling up to 30 s until a connection catches up: an event numbered past its
  `hello`'s `lastSeq` is acked (the hub handles nothing past `lastSeq` before its caught-up
  handler is done), or a ping is answered (all an idle runner can go by). A hand-off (close 4002
  or 1013) or a 503 at the upgrade is followed by a wait up to 1 s each time. It numbers
  events with a seq kept in `state/<runnerId>/state.json` (per pairing, like the backlog and
  `sessions.json`: a re-pair only rewrites `config.json`, then removes other pairings' state;
  any safe integer; the hub stores seqs as `bigint`),
  keeps unacked ones in `backlog.jsonl` (append-only, compacted as acks come, replayed after a
  restart) and resends them after `hello`, oldest first,
  keeping at most 500 events and 4 MiB in flight (half the hub's limits). While events wait,
  consecutive text deltas of a session are coalesced (up to 32k characters each, never across a
  new assistant message's first delta), and while a
  session has a text event not acked yet, its new text waits without a seq and goes out as one
  event once that one is acked, at most 1 s later, once it reaches 32k characters, or right
  before the session's next other event (as cloud sessions' `textStream` does): a slow server
  gets one text event per session per round trip, not one per streamed delta. Past 20,000
  events or 32 MiB waiting, every live session ends with an `error` ("Dispand unreachable"),
  only errors are kept, and no session starts until the backlog drains below half. Every event goes
  through `protocolEvents` (`apps/runner/src/sanitize.ts`) first: NUL and lone surrogates become
  U+FFFD, strings are cut to the protocol's maxima (a `result` then ends with "[truncated]") and long text deltas split, each event
  within a 1 MiB frame. Then every frame, the hello and replies included, is parsed as the hub
  parses it before it goes: one the hub would drop (unacked, so sent and dropped again at every
  reconnect, which can keep the connection from turning ready) isn't sent. An event gets no seq
  and its session an `error` instead, a reply isn't sent (the server's request times out), and
  the hello connects again; the runner logs which field failed, never its value. Outputs are never cut: `submit_outputs` refuses oversized values back
  to the agent; nor are permission prompts: a tool input too large to show whole is denied
  without asking. `Sessions`
  starts each `session.start` in a fresh per-run folder from `resolveWorkdir`
  (`<roots[0]>/runs/<runKey>`; `SessionStart.cwd` has no other mode) through `startClaudeSession`: the Claude Agent SDK's `query` in streaming-input mode,
  running the machine's `claude` with the user's settings only (`settingSources: ["user"]`,
  never the run folder's), resuming only a CLI session the runner recorded for that run key
  (`sessions.json`). A daily sweep removes the run folders nobody used for the config's `keepRunsDays` days; the one at start only dates them
  (`cleanup.ts`, by the times in `last-use.json`; [sessions.md](../security/sessions.md)). It logs one line when a session's CLI starts and one when it ends: the
  session id, the run key, the harness and the outcome, never a prompt, result or error text.
  A session that fails (`failure.ts`) reaches Dispand as a sentence for the kind of failure
  (its start, Claude Code, Codex, a message Codex didn't take, its run folder, a resume with no
  folder), or as the words of a refusal written for Dispand (`Told`: a tool, plugin, skill
  package, memory file or bypass refused, naming only what Dispand sent); the error's own words,
  which may hold host paths, command lines and output, go to the runner's log only.
  Claude Code and Codex run as the runner machine's user, with that user's
  profile (settings, instructions files, memory, hooks, sign-in), which the session's agent
  sees and uses. A chat whose agent calls `submit_outputs` with no expected values completes
  without an owner confirmation, on both native and cloud harnesses. Workflow chats that hand
  values to later steps still ask for confirmation. Old pending empty confirmations remain
  answerable after an upgrade. No protocol change is needed: starts already carry expected outputs.
  Permission prompts and
  `AskUserQuestion` become `question` events; the agent returns its outputs through the
  `submit_outputs` tool of the in-process MCP server `dispand` (for a step outside a chat that
  expects none, the engine leaves its `outputs-accepted` aside and completes the step with the `result` that
  follows, the last message). `bypassPermissions` needs
  `allowBypass: true` in the machine's config on the bare install; the container runner allows it
  without, since each session's worker container is the sandbox. Native approval callbacks stay active: the
  runner automatically approves native commands and permitted file operations, while managed
  MCP actions still follow their per-agent permissions. Claude uses native `default` mode with
  bypass disabled; Codex uses `untrusted` with MCP server approval mode `prompt`, so read-only
  hints cannot skip the broker. `boundary.ts` is the one permission boundary
  every session runs inside: file edits stay inside the working directory, minus any
  `.claude/` and `.mcp.json` in it (and what their symlinks, or the CLI's user settings and
  hooks, lead to), decided from real paths at
  each call by a PreToolUse hook; "always allow" stays in the session. `config.ts` keeps the
  runner's and the CLI's config out of every root and working directory. `install.sh` writes the unit
  where the user manager looks (its `XDG_CONFIG_HOME`, else `~/.config`) and passes the
  runner's config dir with `--config`.
- **Plan limits (protocol 51):** when a session's CLI reaches its models with a subscription's plan on the machine's own
  login, the runner sends `plan.limits` (not a session event, not acked): each rolling window's length, percent used and
  reset, a model's display name for a model's own window, and whether a limit refused a request. Claude Code's come from
  the SDK's usage read, asked once a turn at its first rate-limit event; Codex's from the `account/rateLimits/updated`
  notifications it sends with each model response (its own `codex` bucket only). A key login sends `null`, which clears
  them. The server keeps the latest per runner and CLI (`runners.plan_limits`), stamped as it arrives. Claude Code's
  report is whole and replaces the last one. Codex's, and a personal session's of either CLI, may name some windows only: the
  server keeps a stored one it leaves out until its reset, so a runner that restarted erases nothing.
  A personal session's (protocol 53) go out on their own `plan.limits`, naming the grant's enrollment, and never with the
  machine's: Codex's from the same notifications, Claude Code's from each rate-limit event's own window (its relay passes
  model requests only, so it asks its provider nothing). Both are sparse: the runner keeps each enrollment's last windows.
  The server keeps them in `subscription_limits` only while that is the enrollment of this runner's CLI, locked in the
  transaction that writes them, and they go with the enrollment. A window kept from an earlier report, or
  reported again as it is stored (same key, percent and reset: the runner sends the ones an update left out), says when it
  first came (`reportedAt`), so it never passes for newer than another runner's. Only its subscriber reads them (`spending.mine`).
- **A Done when check (protocol 66):** `check.run` (only to a runner on 66 or later, `CHECK_PROTOCOL`; refused by the hub
  on a draining connection, as a start is) asks the runner a Job's step last ran on to run a trigger's check command on a
  branch's latest commit (`check.ts`). The runner refuses it while it drains or stops, without a sandbox under gVisor (a plain install, or runc),
  and past `MAX_CHECKS` (4) at once. No run folder is involved: it runs a POSIX script in a worker of its own (no run
  folder mounted, no model route, the public internet only: `publicOnly`) with git's hooks, `fsmonitor`, credential
  helpers, ssh commands and global configuration off, its folder a tmpfs (`CHECK_SCRATCH`, 2 GiB) and no Docker log: the repository must answer an `ls-remote` for `refs/heads/<branch>`
  with no credential (public, unless it came with `gateway`, below; exit 2, no such branch), and that branch's commit alone is cloned, one deep, into a scratch
  folder under the root's `checks` (a SHA-256 repository too), and the command runs there, its errors on its output. Its time limit (1 to 120 minutes, 20 by default), the runner's stop and a `stopAll` (a revocation)
  remove its worker, retried until the runtime confirms it (`removed`) and again until its `docker run` ends; its time limit counts from when the runner took it, and the worker's first process, `timeout -s KILL`, ends it 30 seconds past that limit if the supervisor is gone; `check.ran` carries the commit, the exit code,
  whether it ran out of time and the last 16 KiB of its output, or why it couldn't run. The engine records the check in the
  Job's proof as it sends it (`engine/runner-check.ts`) and ends the Job with the reply; one lost (no reply past its limit
  and 5 minutes, a restart since: a wake-up is set for it) fails the Job, and a Job stopped while it checks ends its check,
  so a late reply is dropped. From protocol 68 (`CHECK_GATEWAY_PROTOCOL`), a check of a Job that holds private code, or of a branch the Job pushed that the server keeps for `publish_branch`, carries `gateway`:
  the runner's supervisor clones through the server's Git gateway with the check's own token (`git-route.ts`, as a session's git),
  its worker narrowed to `gateway.narrow`; the gateway serves it a push of the checked branch that the server keeps for
  `publish_branch`, when there is one, rather than the host's branch. Once that commits, `check.stop` (protocol 67, `CHECK_STOP_PROTOCOL`; no reply, sent only on the
  hub's own connection to the runner, as a session's stop is) has the runner remove that check's worker at once; an older
  runner runs it to its time limit.
- **Draining (protocol 63):** a runner the setup gives time to stop (`DISPAND_RUNNER_DRAIN=1`, beside a stop timeout past
  `DRAIN_MS + HOLD_MS`) drains on SIGTERM before it stops (`drain.ts`): from then on no start is taken or goes live, new or resumed
  (no receipt, as during a shutdown: Dispand sends that same start again after the restart); a session with no turn running is
  aborted at once, without any event; a running turn goes on for `DRAIN_MS` (5 minutes), then is held as at a limit once its
  calls in flight have finished (a hold interrupts the CLI, so never while a call runs), and its session aborted once its cut
  turn ended. A turn still running `HOLD_MS` (2 minutes) later is held and aborted all the same, its calls' outcome unknown;
  a session whose teardown (its worker's removal) outlasts 30 seconds more stops the runner all the same. With nothing
  running it stops at once; a second signal stops it now. As it starts, at each change and every 15 seconds it sends
  `runner.draining` (not acked): how long its turns may still run and each session it waits for, by id, with its state
  (`turn`, `calling`, `holding`), last with none. The hub writes the latest on the runner's row (`runners.drain`: until when,
  and the sessions), which every process reads, and clears it at the `hello` of the runner's next process (one that lists no session: the
  stopping process back on a new socket lists those it still runs, and stays draining). Meanwhile no start goes to it
  (`CliHarness.start` leaves it unwritten), new or resumed: its next process's `hello` sends it (`reconcile`). A person who
  stops waiting has the hub send `runner.hold` (only to a runner on 63 or later, `DRAIN_PROTOCOL`, and before the deadline),
  which holds every turn as soon as its calls have finished, and moves the row's deadline to now. A runner not draining
  ignores it. Sessions aborted so are resumed at the next `hello`, as after a shutdown. A held turn-end the server didn't ask
  for (no limit, no steer) is the drain's: the step waits for its session to end (`resumeAfterSession`, marked `drained`),
  the Job page says it is paused while its runner restarts, and the resume tells the agent its turn was paused at a safe
  point. A Codex turn that had started keeps its input there: it is in the CLI's transcript, so the resume doesn't carry it
  again (one cut before its turn started does go again).
- **Answered inputs (protocol 62):** a Claude Code session sends `answered` with the input numbers a turn's result answered:
  the messages the CLI lists in that result (and those it folded in before them), and the answers a question of that turn took.
  A message taken mid-turn waits for the result that lists it; one taken whose turn never ended, and any input of a Codex
  session, is never listed. They are in the CLI's transcript, which a resume of that CLI session has.
- **A watched browser (`BROWSER_WATCH_PROTOCOL`):** while someone watches a session's Browser, the server sends
  `browser.watch` (for at most 60 seconds, said again while they watch; 0 stops). The runner then takes a JPEG screenshot about
  once a second over the supervisor's own connection to the browser, outside the agent's calls and transcript, and only while the
  agent's own calls left a browser open (a screenshot would open one), and sends `browser.frame` when it changed: the JPEG and
  the page's origin, never its path. A frame with no JPEG says there is nothing to show. Playwright MCP keeps each screenshot as
  a file in the browser's scratch folder, the oldest removed past 32 MiB. The hub hands frames to `BrowserViews`, which gives them to the people
  watching (`runs.browser`) and keeps the last one for whoever comes next, never in the database. This process's own
  reaches only runners connected to it; an installation with several processes replaces it with one that carries frames
  between them, and otherwise a view on another process says live view isn't available.
- **Disk (protocol 61):** after each `hello` and each cleanup sweep, the runner sends `runner.disk` (not a session event, not
  acked): the free and total bytes of its first root's file system, the bytes its run folders held at the last sweep (null, not
  measured yet, until the first one of its process has summed them) and `keepRunsDays`, null while cleanup is off. The
  server keeps the latest per runner (`runners.disk`, null before the first), stamped as it arrives, and the runners list
  gives it.
- **Usage reports and holds (protocol 42):** a session reports the tokens its CLI's calls used
  in `usage` events, before the end of the turn they belong to: per model, the counts since its
  last report (uncached input, cache reads, cache writes and of them those kept an hour, output
  with reasoning), how the CLI reached the model (`key`: an API key or a cloud's credentials;
  `plan`: a subscription) and `estimated` for a call the CLI never reported. Counts and kinds
  only: the one string is a model id, which no word fits (`USAGE_MODEL`); `protocolEvents`
  rewrites any other character, bounds each count and splits a report past 20 models, so no
  report is ever dropped. A model's counts may sum several calls, and from protocol 50 say how
  many (`calls`, absent for one), so the server judges a long-context rate per call. The server holds a session with an untargeted `session.interrupt`
  carrying `hold` (`budget` or `jobLimit`): the session cuts its running turn, starts no other,
  and says so with a `turn-end` marked `held`, at once when no turn ran. Once that comes no call
  of the session's turns is in flight. Background work the CLI runs on its own (Claude Code's
  background agents) is asked to stop, not waited for: what it used comes with a later report,
  or the resumed session's. Unheld, a session without a conversation waits for them: a turn that ends while Claude
  Code's background tasks run decides nothing, and the turn the CLI starts with their results does; if none starts
  within `TASK_WAKE_MS` of the last one's end, the earlier turn's end stands. Codex starts no turn with its subagents'
  results: a turn that ends while their turns run decides once they have all ended. A hold meanwhile is a held end, at
  once on Claude Code, once the cut turns have ended on Codex. Outputs accepted meanwhile go out with the session's last
  event, as theirs completes the step. A `session.stop` then ends the session with `session-ended` alone, no
  `error`, as nothing failed, and its transcript can be resumed. 42 is the first protocol whose runners
  report usage: the hub turns older ones away.
- **Acknowledged delivery (protocol 43):** a session's start, chat messages and answers are
  numbered, and delivered only once the runner says it took them. Their loss would strand a
  session (an answered Approval its CLI waits for) and their repeat would harm it, so each goes
  with `n`, the session's input number: 1 for its first start, then one more for each input in
  the order the server writes them, across its restarts (a resume's start takes the next number;
  a new session id, a reopened chat's, starts at 1 again). The server gives a number at an
  input's first write, once every check made at use has passed (`CliHarnessAdapter`), and writes
  a session's start and inputs one at a time, in number order (the engine's write turn per session,
  `Delivery.inTurn`). The step keeps the last number given, the
  highest received and its start's; each message or answer keeps its own, and what a resume's
  start carried in its prompt (`carried_in`). Every write runs the checks again and builds the
  frame anew from rows, so a right taken back, a paused root or a refused organization stops a
  resend as it stops a first send; nothing stores a frame.
  - **The runner** (`ReceivedInputs`, shared with the server's tests) keeps, in memory, the highest
    number each session starting or live took. A copy at or below it is dropped; the next number
    is taken into the session's queue and receipted with a `received` event, which goes through the
    event stream (seq, backlog, acks) before anything the input causes; a number past the next is a
    gap, which the server never makes: the runner closes the connection (4003), and the next
    catch-up resends from the first number it lacks. A start of a session it doesn't hold is taken
    whatever its number (a start retires the numbers before it that were never received); another
    input of such a session gets the "not running" reply, which makes the server resume it.
    `hello` lists every session starting or running, each with the highest number it took.
    `SessionStart` is strict: a start with a field the runner doesn't know is refused.
  - **The hub** writes a numbered input only through `sendInput`, which knows per connection what
    the runner holds (its `hello`, then each input written): one already there isn't written again,
    and none goes past the next number the runner lacks there. While a connection's catch-up runs,
    an input other than a start, of a session the runner doesn't hold there and the catch-up hasn't
    decided yet (`decide`), isn't written (`undecided`): the session may be lost, and its resume
    decides what follows. Once decided, or once the catch-up is over, such an input is written as
    is, and its "not running" reply resumes the session (a lost idle chat comes back so). A start is
    built for the connection ready when it began (`readyConnection`) and goes on no other (`moved`):
    one built before a drop goes again under its number at the next connection's catch-up, built
    anew from rows, never wider than what is stored for it (its grants are checked when it is
    numbered, its step locked). A permissions update (`session.permissions`) isn't numbered: it is written in
    its session's turn, after a start under way, and narrowed against what the session last had
    (`step_runs.narrowed`), so one read before a drop gives nothing back on the next connection. A
    receipt's time from its write is measured (`dispand.runner.receipt.duration`).
  - **The server's side:** a message's or an answer's `delivered_at`, and a step's
    `start_delivered_at`, are written when the runner's receipt (or the number its `hello` lists)
    covers their number, and not before: a write into a connection that dies is never taken for a
    delivery. When a connection catches up, each session the runner lists gets the inputs it lacks,
    in number order; a session it no longer lists, whose start it had taken, has gone with a
    restart and is resumed; one whose start it never took gets that same start again, under the
    same number (a resume's prompt is built again from the rows it carried; a fresh start gets a
    fresh folder, since the runner may have made the first one). A resume gives its start a new
    number, and in the same transaction drops the numbers of every input the gone session never
    took. Its prompt carries what the gone session's start carried and every input numbered after
    that start, taken or not (for Codex, only its admitted input), as the CLI may have lost them;
    whatever doesn't fit goes after the start, under new numbers. A row carried in a start goes
    only with that start, never on its own. A row is numbered only while no resume of its session
    is owed (`carry_from`) and, for an answer, while it is owed as its sender read it (as words or
    not): a send that read it before a resume decided otherwise writes nothing. A "not running"
    reply counts only once the session's current start was received and no resume is owed: before,
    it answers an input written ahead of that start, which decides alone
    (`dispand.engine.stale_not_running`).
  - **Cloud sessions** are not numbered: the cloud runner's accepted call is their receipt, as
    before. 43 is the first protocol with numbers: the hub turns older runners away, and every
    session live when its runner updates is resumed once, from its CLI session (migration 0157
    counts a start delivered before it as its session's first number, received, and what was
    delivered since as carried by it).
- **A start's files (protocol 44):** a runner session's resume carries the chat messages it owes in
  its start's prompt, a message with files included: its words name each file's path, as a send's
  do, and the start's `files` (`SessionStart.files`, at most 20, each an attachment path) name the
  attachments. The runner copies them into the run folder before the CLI starts (a personal start's
  once its grant's relay is up, which renews the grant during a slow fetch), with the checks
  and the failure line of `session.send` (`copyAttachments`: a file it can't copy is said at the
  end of the prompt, and the CLI still starts). A file the folder already holds, a resumed run's,
  is kept. A start sent again under its number carries the same files, rebuilt from the rows it
  carried. What doesn't fit the prompt or the start's files follows it as messages, as before. A
  personal chat's worker runs one turn, so what follows its start may reach no turn of it: carried
  in its start, the message is part of that turn. 44 turns older runners away.
- **Reasoning effort (protocol 45)** is optional on a session start. Claude Code receives the
  agent's effort as an SDK option and Codex as a thread configuration override, including on
  resume. When the agent inherits its default, the runner leaves the CLI's settings in effect.
- **Steered starts (protocol 46):** a start may carry `steered`: its Job received outside text, and
  the runner starts it the strictest way it has, whatever else the start holds (`asRun` in
  `native-permissions.ts`, then each CLI's options): default mode, denials only, no unasked action
  but the Job server's, no native plugin, no user settings, MCP only through the servers it attaches,
  and no grant lasting the session. The server sends one, and any steering text, only to a runner
  whose protocol is 46 or later; a session of a steered Job started before is ended and resumed
  steered first ([sessions.md](../security/sessions.md)).
- **A fetch names its session (protocol 47):** `GET /runner/packages/<id>?session=<session id>`. A
  package that became a community one since the session's start went unsteered is refused to it
  (409, `packageForRunner`): the runner reports that session not running (`StartAgain` in
  `failure.ts`), and the engine resumes the conversation in a steered start, which gets the package.
  47 turns older runners away: they name no session, so no community package could go to them.
  A community plugin's native files get the same 409, for every session (`nativePluginForRunner`).
- **A call's arguments (protocol 48):** a `tool` event that starts a call may carry `args`, what the
  call was given as a list of `{ name, value }` in the CLI's order, the field that says what it does
  (the command, the file, the search) first (`toolArgs`). At most 30, each value cut at 10,000
  characters and then marked `cut`; the runner masks its session's tokens in them first
  ([sessions.md](../security/sessions.md)). It is the first bump that keeps older runners: the hub
  takes every protocol from `OLDEST_PROTOCOL_VERSION` (47) to `PROTOCOL_VERSION`, records the one
  each runner connected with, and a 47 runner's calls simply come without arguments. A later change
  the oldest runner can't parse or honor raises `OLDEST_PROTOCOL_VERSION` with it.
- **A skill turned off (protocol 49):** a Codex command may carry `enabled: false`, a skill the
  machine's owner turned off in Codex (`skills.config`, by path or by name), the session's copy of
  one included. The server offers neither it nor the workspace skill whose key it carries
  ([Slash picker](chats-and-languages.md#slash-picker)). An older runner leaves such a skill out of
  its list, and the workspace skill shows as before; `OLDEST_PROTOCOL_VERSION` stays 47.
- **A file an agent read (protocol 58):** `files.fetch` names a running session and one file
  (`SessionFile`, an `isAttachmentPath`); the runner fetches it from `/runner/attachments/<id>?session=<id>`
  and writes it into that session's run folder exactly as a chat message's (`copyAttachments`), then
  answers `files.fetched`, with a reason for the agent when the file isn't there. It is a request,
  not a numbered input: a lost reply times out on the server. The server asks only a runner on 58 or
  later (`FILES_FETCH_PROTOCOL`); `OLDEST_PROTOCOL_VERSION` stays 47.
- **A file an agent hands over (protocol 59):** `files.send` names a running session and a path
  inside its run folder (`RunFilePath`: plain parts, no `..`, never under `.dispand`, `.claude`, `.codex` or `.mcp.json`). The runner
  reads it in a child process that walks down the folders one at a time, checks it is still where
  it chdir'd to, and opens the name with `O_NOFOLLOW`: only a regular file with a single link, at
  most 10 MiB, is read, never through a link and never swapped between the check and the read
  (`readRunFile`). It uploads the bytes to `POST /runner/files/<requestId>` with its runner token,
  then answers `files.sent`, with a reason for the agent when it refused. The server asks only a
  runner on 59 or later (`FILES_SEND_PROTOCOL`); `OLDEST_PROTOCOL_VERSION` stays 47.
- **A runner tool with its own image (protocol 60):** no message changes. A runner on 60 or later is
  known to take `sandbox.image` in its config (`SANDBOX_IMAGE_PROTOCOL`); an older one may refuse its whole
  `config.json` with it. `runners.list` says so per runner (`sandboxImages`, a container runner on 60 or later), and
  the catalog shows such a tool's snippet only once one does. `OLDEST_PROTOCOL_VERSION` stays 47.
- **A plugin's stdio server on a runner (runner side):** the runner runs plugin code only
  when its own record allows exactly that code. `allowedPlugins` in the machine's config holds,
  per plugin name, the content digest and the launch entry; `dispand-runner allow-plugin <tool
  id> <name>@<digest>` writes it after fetching the files itself (`GET /runner/plugins/<tool
  id>`), recomputing the digest and a typed yes. `@dispand/runner-protocol/digest` (Node only, shared with
  the server, which computes the digest it shows) computes the digest
  (`sha256:` over every file sorted by its path's UTF-8 bytes: path, NUL, length, NUL, bytes) and
  the canonical entry (keys sorted, `env` keys sorted, `cwd` default `./`). `pluginLaunch`
  (`plugin-servers.ts`) checks the record, the digest and the entry before writing anything, then
  materializes the files read-only under `<state>/plugins/<name>/<hex digest>/` (a temporary
  folder renamed into place, so an existing one is complete and reused), resolves a `./` command
  by real path inside that root, keeps `cwd` inside it or `<state>/plugin-data/<name>/` (kept
  across digests), expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` once in `args`, `env` values and
  `cwd` only, and sets both last over `env`. A refusal is a `PluginRefused` whose message names
  only the plugin and digests, logged by the runner, and it comes back as the session's error or
  the tool's `actionsError`. `launchPluginServer` takes a `plugin` reference (protocol 30, in
  `McpServerRef` and in `tool.discover`/`tool.call`): it checks the record against the reference
  first, launches the folder it already wrote for that digest, or else fetches the files
  (`fetchPlugin`) and calls `pluginLaunch`. Sessions launch every plugin reference before
  anything else and hand `mcp.ts` the launches, which start behind the MCP proxy from the
  plugin's own `cwd` and `env`; `tool.discover` and a poll's `tool.call` start the launch directly.
- **A plugin's stdio server on a runner (server side):** install and update keep a standard
  plugin's files when it has a stdio server (`plugin_files`, `plugins.digest`; at most 500 files
  and 11 MiB, so their base64 fits the runner's 16 MiB response cap; a larger plugin installs and
  updates keeping none, noted in `notImported`, and adding its stdio servers is refused (`noFiles`); `fs.ts` `readRunnerFiles`), and `components.mcpServers[].entry` holds
  the launch entry. We decided against a launch column on the tool: the entry is read from the
  plugin, so an update that changes it changes the digest and needs a new `allow-plugin`.
  `plugins.addServer` with a `runnerId` and the reviewed digest (or a setup item from a server
  picked with its runner) adds a runner tool with no `runner_tool`, linked by `plugin_id` and
  `plugin_component`; on another runner, another such tool named for that runner (one per runner and server). `plugins/runner-servers.ts` `runnerTarget` is the one place that turns a
  runner tool into what its runner is sent: its own server's name, a `PluginServer`, or why not
  (its plugin was removed: uninstalling keeps the tool, which then reports so). Sessions
  (`engine/tooling.ts`), listings (`refreshRunnerActions`) and polls (`tools/poll.ts`) go through
  it, and `GET /runner/plugins/<tool id>` (`pluginForRunner`, its span and
  `dispand.runner.plugin_files`) serves the files to that tool's runner only. The tool's page shows
  the command, the digest, the `allow-plugin` line and, when the command isn't a file of the
  plugin, that the record covers the command line only. A plugin in the Claude layout keeps no
  files: its stdio servers stay runner config entries.
- **Runner distribution:** `pnpm build` bundles the runner with esbuild into
  `dispand-runner.tgz` and copies it with `install/install.sh` into
  `apps/web/public/runner/` (gitignored), so the web app serves `/runner/install.sh` and
  `/runner/dispand-runner.tgz`. `apps/web` lists `@dispand/runner` as a dev
  dependency only so that the runner builds first. `install.sh` takes `--server` and runs
  `pair`, which shows the link where a manager approves the machine. It unpacks a build beside the
  installed one and swaps them by renames, putting the installed one back if that fails. Add Runner no longer shows it:
  `runners.setup` gives the container runner's `pair` command.
