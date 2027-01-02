---
title: Sandbox and what a runner may do
description: How a container runner isolates each conversation, what a bare install does not isolate, and what Dispand can and cannot make a runner run.
sidebar:
  order: 13
---

This page explains what protects the machine, your credentials and your other conversations when agents run Claude Code or Codex on a runner. It describes the container runner first, then the bare install.

## The container runner

The container runner uses two images, both published for amd64 and arm64:

- The **supervisor** (`ghcr.io/polystartup/dispand-runner`) is the runner itself. It holds the pairing token, the model keys, any subscription sign-ins, and the permission checks.
- The **worker** (`ghcr.io/polystartup/dispand-runner-worker`) runs one conversation's CLI. The supervisor starts one per conversation.

A worker:

- runs under gVisor (`runsc`) when the machine has it, as a non-root user, on a read-only image, with no added capabilities and no way to gain privileges;
- mounts only its own run folder, that conversation's transcripts, the Claude Code install (read-only), its skill packages (read-only) and any native plugins granted to its agent (read-only);
- gets a fresh, empty home for the CLI at every launch, so nothing it writes loads again as settings, hooks or plugins;
- gets none of the supervisor's environment and none of its credentials.

One conversation's worker never sees another's run folder or transcript.

### What a session has

Besides Claude Code and Codex, a worker holds:

- `git`, `ripgrep` (`rg`) and `curl`;
- Python 3 with four document libraries:
  - `reportlab` makes PDFs from scratch, such as a report or an invoice with tables;
  - `pypdf` reads PDFs and merges, splits, stamps or fills them in;
  - `openpyxl` reads and writes Excel `.xlsx` files;
  - `python-docx` reads and writes Word `.docx` files;
- `pdftotext` and `pdftoppm`, to pull the text out of a PDF or turn its pages into images;
- `unzip` and `jq`;
- Node with `npm` and `npx`, and `pnpm` and `yarn` through Corepack, which runs the version a project's `packageManager` field names.

So an agent can read and write PDFs, spreadsheets and Word files in its run folder. Nothing else can be added: the image is read-only and the home is fresh at each launch. A package a session installs in its run folder with `npm` or `npx` lasts only for that conversation. What `npx`, Corepack and `pnpm dlx` download goes to the run folder's `.dispand/cache`, which git ignores, and is deleted with the run folder. Once a Job holds private code, `npx` and `pnpm` still work, but Yarn doesn't: Corepack downloads it from Yarn's own servers, which such a Job can't reach. LibreOffice and a browser are not included. A bare install uses the machine's own programs instead, and an agent on a model API has none of these.

### Network

Each worker gets its own Docker network, a small subnet of `198.19.0.0/17`. Its only route out is its supervisor, through an HTTPS proxy. The supervisor refuses connections to:

- cloud metadata endpoints (AWS, GCP, Azure, Alibaba, Oracle, Linode),
- loopback and link-local addresses,
- the host's own addresses,
- every network the supervisor itself is on, which includes other containers and other workers.

Other private addresses stay reachable, as they would from the machine itself. Do not run the supervisor on a machine whose internal network you want agents kept out of.

Model keys are added by the supervisor on the provider's model requests only. See [Model keys and machine logins](credentials.md).

### Tools

A session's tools (the Job's own tools, tools added by URL, runner tools) are connected by the supervisor. The CLI reaches them only through its own channel, and each call is checked by the permission broker first. No process in the worker holds a tool's address, token or command. See [Tool permissions](../inbox/permissions.md).

Only a container runner offers Claude Code's [workflows](../automate/jobs.md#workflows) and its messages to a helper: there, a workflow's agents and the helpers stay in the session's worker. A session on a person's own subscription doesn't offer them.

### gVisor or runc

At each start, the runner uses gVisor when Docker has `runsc` and a probe worker runs under it. It asks up to 5 times, 2 seconds apart, when Docker or the probe fails. While the probe fails because the disk is full, it keeps asking, and connects to Dispand only once there is room. Otherwise it uses Docker's default runtime (runc). Under runc:

- Claude Code runs in every permission mode, and restricted sessions run. A restricted session is a Job where Stem settles a plugin update's conflicts.
- An ordinary Codex session is refused with `this runner's host has no gVisor: it runs only Claude Code and restricted Jobs there, not this Codex session`. Install gVisor and register it with Docker.
- Personal subscriptions are not available.

### The self-test

After the runner starts, a probe worker checks the sandbox's guarantees on this host. Until it passes, the image starts nothing Dispand asks for, and every session is refused with `this runner image starts no session, CLI or tool until its sandbox is available`. The check runs at each start. When it couldn't run (`host-addresses` or `probe-worker` in the log, or a full disk), the runner tries again every 30 seconds. After you fix any other cause, restart the runner (`sudo docker restart dispand-runner`). If you changed its container's environment, recreate the container. The runner's log (`sudo docker logs dispand-runner`) says which of these happened:

- `dispand-runner: sandbox self-test passed on runsc` (or `runc`)
- `dispand-runner: this host failed the sandbox self-test (…): every session is refused`
- `dispand-runner: the sandbox self-test didn't run, every session is refused: …`

On rootless Docker or Docker Desktop, where Docker's network is not the machine's, set `DISPAND_HOST_ADDRESSES` to the machine's addresses (see [Docker Compose](docker-compose.md)). Without it the runner refuses every session.

### The Docker socket

The supervisor gets the Docker socket, which is root on the machine, to start workers. Workers never get it. Keep other workloads off a runner machine.

## What the machine's configuration decides

Dispand cannot change a runner's `config.json`. The runner takes these from it, whatever the server asks:

- **Where sessions run.** Only in fresh per-run folders the runner creates under its first root, `<root>/runs/<run key>`. It refuses a folder that already exists and any path with a symbolic link. It resumes a CLI session only for a session ID it recorded itself.
- **Bypass permissions.** On a bare install, a harness set to **Bypass permissions** is refused unless the runner's configuration sets `allowBypass` to `true`. A container runner allows it without that setting, because each session runs in a worker container, which is the sandbox: any manager can pick the mode for a harness on it. See [Runner configuration](config.md).
- **Which commands start.** The only commands a runner starts for a session's tools are the MCP servers listed in its own configuration, plus plugin servers whose files match a digest you allowed on that machine. The server names one; it never sends one.
- **Sessions load no project settings.** A run folder's own `.claude/`, hooks, `.mcp.json` and `CLAUDE.md` are not loaded. Only the CLI's own user settings load.

Inside a session:

- File edits stay inside the run folder, and never into `.claude/` or `.mcp.json`.
- Claude Code asks before every shell command, and Codex before every command it does not know as read-only, unless the harness uses **Bypass permissions** or a saved allow rule or one of the CLI's own rules lets it through. "Always allow" lasts only for the running session.
- Codex runs with approval policy `untrusted`. Unless the harness uses **Bypass permissions** (which runs under Codex's `:danger-full-access` profile, with no sandbox), its sandbox profile reads everywhere but writes only in the run folder, and the runner and the CLIs' own configuration folders are denied. A Codex session is refused if the machine's Codex configuration overrides the sandbox (the message says to remove `sandbox_mode` from `~/.codex/config.toml`).
- Files attached to a chat message are copied read-only to `.dispand/attachments/` in the run folder, never as configuration.

What Dispand can do through a runner: start a session in a new run folder, send it messages and answers, stop it, ask the runner to list its CLIs and models, and call the tools the machine's configuration names. What it cannot do: write the machine's configuration, send a command for the runner to start, or change a runner's credentials.

Runner messages to Dispand about failures are generic, such as `the session couldn't start on this runner: the runner's log says why`. The details stay in the runner's own log.

## Where conversations live

A conversation's files and transcript stay on the disk of the runner that ran it. The runner's own cleanup, off until you set [`keepRunsDays`](config.md#keeprunsdays) in its `config.json`, removes them after that many days without use. On a bare install, Claude Code and Codex also keep their transcripts in `~/.claude` and `~/.codex`, which cleanup leaves alone. Whoever administers that machine can read them, even for a private conversation. A conversation that moves to another runner is sent there whole, and its copy on the old runner stays. The sharing dialog names the runner for this reason.

## The bare install

A bare install has no workers. Claude Code and Codex run on the machine as the user who installed the runner, with that user's profile: settings, instruction files, hooks and sign-ins. Agents on that runner see and use them. Every conversation's files are in one user's folders, and a command that is approved, or any command under bypass, can read them all. Choose the user on purpose. An organization that needs conversations kept apart from colleagues runs the container image. See [Bare install](bare-install.md).

## A paired runner is your own machine

Dispand's limits on a runner's messages contain its mistakes, not an attacker. If a runner is suspect, delete it in Dispand. Its token stops working at once. The runner ends its sessions and stops its CLIs when it learns of the deletion: immediately if it is connected, and when it next tries to connect if it was offline. See [Manage runners](manage.md) and [Security model](../reference/security.md).
