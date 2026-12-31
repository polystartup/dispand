# The server and a runner

- **Pairing is approved in the browser, and only the machine's own secret collects it.** `dispand-runner
  pair` sends `POST /runner/pair` (public) the machine's name, OS, architecture and runner version and a
  secret of 32 random bytes it never shows; the server keeps the secret's SHA-256 and the address it saw
  (`X-Real-IP`), and answers a short code (8 characters, SHA-256 at rest) and the link `/pair?code=…`.
  The code is not a secret: it is printed, put in a link and shown in the browser, and it only finds the
  request. Someone who works in the workspace opens the link, sees the machine and approves it into that
  workspace as their own Private runner, or as a Workspace one with Manage runners (`runners.approvePairing`, their
  role read in the transaction that writes), or refuses it.
  A runner shows who approved it and for which workspace before it saves the pairing: only `POST
  /runner/pair-collect` with the secret then gets the approval, the approver's name and email, the
  workspace's name and whether the approver may manage the workspace's runners now. The runner prints
  them one labeled field a line, without control or direction characters, and saves the pairing only once it is confirmed: by its operator on
  its terminal, or on stdin with `DISPAND_PAIR_CONFIRM=1` (which `npx dispand runner` and `install.sh` relay from the
  person's terminal); by `DISPAND_PAIR_APPROVER`, the approver's email set on the machine beforehand,
  which then decides alone; or, with neither, only when the approver may manage the workspace's runners.
  Its answer names the approval's runner: an answer for any other is refused, so an approval is single
  use and bound to that one request. Accepted, the same endpoint gives the runner's token, minted at that
  moment, the server's runner image tag and, if the approver chose it, an enrollment challenge of the
  approver's; once, within 10 minutes of the approval. Declined, the runner, never given a token, is
  revoked and the request refused, so nothing collects it again. A runner older than protocol 73 is given
  its token at once only when its approver may manage the workspace's runners, else told to update
  (426); a runner shows nothing from, and saves no token of, a Dispand that hands it a token without an
  approval to confirm. Unknown, expired and collected secrets get the same 401; a
  request expires 10 minutes after it was made; at most 5 requests wait at once from one address (`X-Real-IP`: the IPv4 address, or the IPv6 /64, which one connection is commonly given whole), counted and written under one lock per address so requests sent together can't pass it, and a refused one frees its place (429 past it). There is no limit across the install, so requests from other addresses never wait on these; without `X-Real-IP` (the app reached without the proxy in `deploy/`), requests have no limit. The request is written in no workspace and outside SYSTEM, which only reads it.
  Both endpoints read at most 2 KiB of body (413 past it) and make no span. **The risk we accept:**
  someone who gets a manager to approve their code has a runner in that workspace, which then runs the
  Jobs and chats that pick it. The approval page shows what the machine says about itself (name, OS,
  version), which an attacker chooses, beside the address Dispand saw, which they don't, and says so;
  only a person approves, never a Job, a Workspace runner only with Manage runners, and a runner approved by mistake is revoked like any
  other. The runner keeps the image tag only when it names `ghcr.io/polystartup/dispand-runner`, and
  runs nothing from it: it only says when its own container runs another image.
- **`npx dispand runner` runs the setup script it was released with, and the key never goes through
  Dispand.** It runs on the person's Mac or Linux machine with their rights: it makes a local VM (Tart or
  Multipass, installed with Homebrew or snap only after they say yes) and runs in it, as root, the
  `cloud-init.sh` bundled into that release of the package, never a script fetched at run time. On
  Linux it can instead run that script on the machine itself (`apps/cli/src/linux.ts`): only on a
  system it was tried on, only after listing what will be installed or changed and getting a yes,
  through `sudo`, which reads the password from the terminal itself (nothing is ever written to its
  stdin but the script). The script adds gVisor's runtime to Docker's `daemon.json` after a copy of
  it and keeps every other setting, never restarts Docker, and never replaces a `dispand-runner`
  container: a paired one stops the command. That container then gets the host's Docker socket,
  root on that machine, as with the Docker Compose target. The runner is paired only after gVisor
  started a container there, and the command succeeds only when the runner's own sandbox self-test
  passed on `runsc`; otherwise it stops the runner and says so, or, when stopping it fails, gives the commands that stop it. With Tart it starts
  from the runner's Tart image of that release, by digest (built by CI with signed provenance; it holds
  no key, password, machine ID or pairing, which `check-tart.sh` checks), else from Tart's Ubuntu image
  by tag; the runner image the script names is a tag, like the manual setup's. After pairing in a VM it shows
  the image Dispand named beside the one the runner runs and moves the runner only if the person
  types yes (the default keeps it): an older image may lack fixes the installed one has. It takes only an `https://` server address.
  Before it changes anything, it asks that address for `/runner/build.json` (a GET with no credential, redirects not
  followed, the body read only on a 200): the one request it makes beside the setup. The approval page it opens is built from that address and the code, never from a
  link the server printed, so a server can't send the browser elsewhere. The provider key is typed
  hidden and goes to the runner on the VM tool's own exec (or `sudo` on this machine), on stdin (never argv), and
  never to Dispand. The package is published to npm from CI with provenance (trusted publishing,
  no stored token).
- **Runners authenticate with a revocable token**, never a session. The token (32 random
  bytes) is shown once to the runner and stored as SHA-256. Every request body is capped at 1 MiB by the production server (11 MiB for
  `files.upload`, `files.hold`, `rows.import`, `rows.importNew`, `skills.create` and `skills.update`, and up to 20 files of 10 MiB in base64 for `/mcp/job/files`; a chunked body without a length is refused with 411). A runner is bound to its workspace before pairing.
  CLI job placement and runner access to job attachments and agent skills check this binding.
  An upgrade with conflicting legacy runner placement waits for an explicit database administrator
  assignment. Existing bearer tokens keep their values.
  Revoking a runner clears its token
  and closes its connection in the process that serves it, which takes nothing more from it, and an upgrade still in flight is refused.
  An install with several processes carries the revocation to the one that holds the connection, through its own adapter. The runner then ends its
  sessions and stops their CLIs (closed as revoked, 4001, or refused at a reconnect, 401) rather
  than keeping them for a reconnect. A runner's
  frames are capped at 1 MiB, and its connection is closed past 1000 messages or 8 MiB waiting
  to be handled; every protocol string, list and record has a maximum. A paired runner is the
  owner's own machine: these limits contain its mistakes, not a hostile runner, which a workspace manager
  revokes. What it says its CLIs used (each model's counts and, from protocol 50, how many calls they sum) is
  taken as it says, within those bounds: a runner that reports less, or more calls, lowers what its own
  workspace counts, as dropping a report already could. Its CLIs' plan limits (`plan.limits`, protocol 51) are only window lengths, percents, reset times, a model's display name and whether a limit was reached, for the machine's own login; a personal subscription's (protocol 53) carry the same allowlist on their own message, naming its enrollment, and are kept only while that is this runner's CLI's enrollment, for its subscriber alone (a runner can't put them on another person's or runner's enrollment). Its disk report (`runner.disk`, protocol 61) holds numbers only, never a path, a folder's name or a run key, and decides nothing. What a draining runner says it still waits for (`runner.draining`, protocol 63) is its own session ids, states and a duration, written on its own row (`runners.drain`, at most once a second per runner, reconnects included) until the `hello` of its next process, and shown; it decides one thing: no session starts or resumes on that runner meanwhile, which only holds back its own workspace's work on it, as staying offline already could. The ids are shown only beside the Jobs of that runner a person may read. The server's `runner.hold` only makes it hold its own turns sooner, as a limit's hold already could. What a session says a finished turn answered (`answered`, protocol 62) is input numbers only, of that session's own inputs: a resume of its CLI session skips those, so a runner that lies keeps only its own session from being told again what it already took, as dropping that input could. They are shown as reported; the only things that read them to decide are the two plan limits (`spending/plan-holds.ts`): a subscriber's own on their own subscription (`subscription_plan_caps`), and a manager's on the runner's own login (`runners.plan_caps`), which say which windows are at or past them. While one is, Dispand starts no new turn on that subscription (`spending/holds.ts`), on the runner's login only for work nobody waits for; a turn under way, and each `grant.check` of it, never asks. A runner that reports false figures for an enrollment it holds can hide or fake its own subscriber's limit, and nobody else's: at worst their work there waits, or goes past the share they set. One that reports false figures for its own login can do the same to its own workspace's automatic work on that login, never to a chat, another runner or another credential. The limit is never sent to the runner, which can't set it. A runner older than the oldest protocol the server takes is refused (426) only once its token is
  known, and a `tool.discovered` reply only answers a request sent to the runner that replies. A runner's events only reach the sessions the engine started on that runner; events
  for any other session are ignored, receipts included (protocol 43): a runner that claims to have
  taken inputs of its own sessions it never took only loses them, which it could already do by
  dropping them. Numbers come from the server only; the runner refuses an input past the next one
  it lacks by closing the connection, so nothing is taken out of order. An input sent again is
  checked as on its first send and built from its rows at that moment: no frame is stored, and a
  Job's token stays sealed at rest. The pairing secret is never printed, and never in a command line
  other local users could read. Tokens, secrets and codes are never logged, and logs carry no error text, only its kind and
  Postgres code.
- **The runner does not trust the server blindly.** Its config on the machine, which the
  server can't change, decides where sessions may run: only in fresh per-run folders the runner creates,
  `<roots[0]>/runs/<runKey>` (refused if it exists; no symlink on the path from the root:
  `runs` is a real directory and the folder's real path is exactly `<root>/runs/<runKey>`; only resuming reuses a folder, and only for a CLI session id the runner itself recorded for
  that run key, in its state dir, mode 0600), and, on the bare install, whether `bypassPermissions` is allowed at all
  (`allowBypass`, off by default). The container runner allows `bypassPermissions` without that opt-in:
  each session runs in a worker container of its own, which is the sandbox, so bypass reaches nothing
  past the worker, as native plugins there need only their per-agent grant. Only a manager sets a
  harness's permission mode. Claude Code always gets
  `disableBypassPermissionsMode`: the runner implements native command/file bypass through its
  approval broker so managed MCP calls cannot skip their per-agent permission checks. Unresolved
  file paths still ask the owner. Sessions load the user's own Claude Code settings only,
  never a run folder's `.claude/` settings, hooks, `.mcp.json` or `CLAUDE.md`, on start or
  resume. On the bare install, Claude Code and Codex run as the runner machine's user, with that user's own profile:
  its settings, instructions files, hooks and sign-in; in the container image each CLI's home is fresh at every launch ([sessions.md](sessions.md)). Agents on that runner therefore see
  and use that profile (without the CLI's own tools for the user's other sessions and their account: [sessions.md](sessions.md)), and whoever pairs a runner chooses that user.
  The server URL must be `https://` (plain http only to
  loopback), in the config, `pair` and `install.sh` (`--update` takes it from `config.json`,
  which it never changes, and checks it the same way).
- **A file attached in a chat reaches only that chat's agent, and never as configuration.** The
  owner attaches files in any chat (`files.hold`: any member, refused to a Job, not a tool): each
  is held for them (no table, no Job), counted in the organization's total from then on, removed a day
  later if no message carries it. `runs.sendChat` gives the files it names to the message's Job
  in the transaction that writes the message (`takeChatFiles`: the sender's own held files only, all
  or none, within 20 files of 10 MiB and the Job's totals, under the Job's files lock); a Job
  can't name any (`FORBIDDEN`). A cloud model gets them as image, PDF or text input, read from
  disk at each model call and never stored in its transcript; a PDF's pages are read by pdf.js in
  a child process with no environment, a 96 MB heap and 5 seconds, never in the server's own, and a Word or Excel file's text
  in one of its own kind ([agents.md](agents.md)). A CLI session gets each one copied
  by its runner to `.dispand/attachments/<attachment id>/file<.ext>` in the run folder, every part
  made by Dispand (the original name gives only its extension, letters and digits); the original
  name is words in the message, never a path. Both the server (before it names a path,
  `chatFiles`) and the runner (`session.send`'s and `session.start`'s schemas, then again before writing,
  `apps/runner/src/attachments.ts`) refuse a path that isn't `isAttachmentPath`: so never a
  `.claude`, `.codex` or `.mcp.json` segment nor a `CLAUDE.md`, `AGENTS.md` or
  `AGENTS.override.md` (in any case), which a CLI would read as configuration or instructions.
  The runner writes only through a `.dispand` and folders below it that are real folders, and
  creates each file from inside its folder (a child process that `chdir`s there and checks its
  real working folder first), so a live session swapping a folder for a link meanwhile sends the
  write nowhere else; files are created `O_EXCL|O_NOFOLLOW` and made read-only by descriptor. It fetches the bytes at `GET /runner/attachments/<id>` with its
  own token, which serves a file a chat message carries, of a Job with a session on that
  runner, or, naming a session (`?session=`, `files.fetch`), a file that session's Job may read then
  (`fileForRunner`: the session on that runner, in the same workspace, the Job holding `files_read`
  and the file within its tables); and nothing while the install refuses the runner's organization.
  A runner may fetch such a file unasked: never more than its Job reads through the tool, and the
  download has no Audit row of its own (the `files_read` call has). The child that writes
  gets no environment.
  The other way, the server may ask a runner for a file of a session's run folder that its agent hands over (`files.send`,
  protocol 59, for `files_save` with a path: [agents.md](agents.md)): a `RunFilePath` of plain parts, never `..`, the
  runner's `.dispand` nor a CLI's `.claude`, `.codex` or `.mcp.json`, read anchored (`readRunFile`: no link followed, a
  regular file, at most 10 MiB) for a session the runner holds, and uploaded only to the request the server minted for
  that session (`POST /runner/files/<requestId>`). It reads nothing outside that session's run folder.

- **A Private runner or model key serves only its owner's own work, read at each use.** Whose own work a run is,
  for these, is one function (`servedFor`, `runners/serves.ts`), asked by every check: a rule's match, a queued slot's
  handing, a start, a resume, a message, an answer and each call to a model's provider. It is their chat they haven't
  shared and what it consults, and the Jobs of their private trigger; never a shared chat, a Job of a Workspace
  trigger (opening one for a private account on a tool consents to that tool alone), one started by hand on a
  Workspace button, or Stem's, which works for everyone. A Take next list's next Job is read as it will be once made.
  A session refused for it fails and is told to end, a turn under way included. Stem and a rule saved for it name no
  Private one, and an agent is saved only on a harness and runner its saver may use. The table test of
  `runners/serves.test.ts` lists each case. A Private harness that holds its owner's model key spends their money, so it
  serves only work their subscription would (`harnessServes`, with `ownSpendOf` in `runners/grants.ts`): never a Job of
  their schedule or trigger kept on the workspace's model key, nor a Job someone else ran again. The second test of
  `spending/payer-matrix.test.ts` lists each case.

- **Who adds one.** Anyone who works in the workspace (never a Read-only person, nor a Job) may pair a Private runner
  or save a Private harness or model key; a Workspace one, or making one's own Private one Workspace, takes Manage
  runners or Manage harnesses and model keys, read again in the transaction that writes (`requireAdder`,
  `workspace/people.ts`; the access dialog's `mayGive`). A CLI harness is never wider than its runner, and its runner is
  one its saver may use; no save, move or access change leaves a Workspace harness on a Private runner, nor Stem on a
  Private one. A base URL, a compatible provider, and a CLI mode wider than Default
  on a runner other than one's own Private one take Manage harnesses (`refuseWider`). Its owner may rename, refresh, update, stop and revoke their Private runner, and change or
  delete their Private harness; the rest takes the permission. Someone else's Private harness, its key, address, model,
  token cap and limit included, only its owner changes: Manage harnesses deletes it, nothing more, and the harness list shows it
  only to Oversee private items (`changeable`, `seen`, the harness test "only its owner changes a Private harness"). Its
  prices, which value what its key spent, stay Set budgets and limits' to set, as every harness's. On its owner's key, a
  Job's limit per Job is a hard stop on what that key spent, counted apart from the workspace's spend: the call isn't
  made and the step ends, with no held state and no answer that lets it go on (`decide`, the matrix test of
  `spending/payer-matrix.test.ts`). A model key made Private loses its key, so a
  Private key is always one its owner put there (a key they already know, the workspace's too, they may paste into
  their own), and making one that holds the workspace's key Private takes Manage harnesses; shared
  again, a provider that needs a key gets one first (`refuseKeyTaken`, the access test "a model key made Private loses
  its key"). Nobody takes over a runner or harness, and its owner
  never changes: whoever holds the machine or the key stays whoever registered it. Members never see who registered
  one; its owner sees their own name, and whoever oversees the workspace sees it as for any item. When someone is
  removed from a workspace, their Private runners there are unpaired and their Private harnesses deleted, or, one an
  agent still names, its key erased (`endPrivateServing`, `runners/subscriptions.ts`), each in the Audit. Made
  Read-only, they keep them, and they serve none of their work until the role comes back, read at each use (`servedFor`).

- **A runner is given a run only if whoever registered it may open each restricted item the run uses**, a Workspace
  runner too, read at each use (`holdsRun`, `runners/serves.ts`): its agent, its trigger (a chat's own included) and the
  limits of the run and its conversation (`limitsOpen`), and once the run read a table only managers open, that they
  manage the workspace now. Every way a run's content leaves for a runner asks it of the runner it may reach: a request
  with the runner's own token (a session's file, a chat's file), of that runner; a request with the Job's token (a
  platform or installed tool's answer, a file handed to a plugin tool, a Git fetch through the gateway), of every runner its
  steps were on as the token was checked (`jobOfToken`) and are on now (`heldWhereItRuns`); a Git fetch with a check's
  token, of the check's runner too (`answerHeld`). A tool call refused so still stands in the Audit.
  Decided: whose conversation the run is in is not asked. The conversation is the work itself, not an item it uses, and
  a Workspace runner is there to serve everyone's own chats. Whoever holds the machine can read everything that runs on
  it, private conversations included; pairing or widening a Workspace runner takes Manage runners, and whoever wants a
  machine nobody else holds pairs a Private runner or uses a model key. Later reviews: a registrant reading another
  person's unshared chat on such a runner is this decision, not a finding.

## Runner updates

Installer-managed runners poll the authenticated `/runner/update` control channel independently
of the session protocol. Only someone with Manage runners, or the owner of a Private runner, can request its update, never a Job.
An update executes the existing installer from the runner's locally configured server (no
redirects), in a transient systemd user unit so it survives restarting the runner. The server
cannot supply a command, URL or local configuration through the update request. As with the
initial installation, the configured Dispand operator is trusted to supply runner code.
