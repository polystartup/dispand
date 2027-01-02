---
title: Runner configuration
description: Reference for a runner's config.json, the dispand-runner commands, where the files live and how to edit the configuration in the container.
sidebar:
  order: 16
---

A runner's `config.json` belongs to the machine. Dispand's server can never change it. It holds the pairing token, so its mode is `0600`. Restart the runner after you edit it.

## Where the file is

| Runner | Location |
| --- | --- |
| Container runner | `/var/lib/dispand-runner/.config/dispand-runner/config.json`, inside the `dispand-runner` container (on its `dispand-runner` volume) |
| Bare install | `~/.config/dispand-runner/config.json`, or under `$XDG_CONFIG_HOME/dispand-runner` when that is set |

The runner also keeps its state (the last event number, events Dispand has not acknowledged yet, the CLI sessions it can resume, when each run folder was last used) in `state/<runner id>/` next to it, and skill packages and plugin files under `~/.local/state/dispand-runner` (or `$XDG_STATE_HOME/dispand-runner`). That state folder must not be inside `/tmp` or `TMPDIR`, or the runner does not start.

## Keys

```json
{
  "server": "https://dispand.example.com",
  "roots": ["/var/lib/dispand-runner/work"],
  "allowBypass": false
}
```

| Key | Type and default | What it does |
| --- | --- | --- |
| `server` | String, required | Your Dispand's address. Must be `https://`. Plain `http://` is accepted only for `localhost`, `127.0.0.0/8` and `::1`. |
| `roots` | List of absolute paths, at least one | Where sessions run. Each new session gets a fresh folder `<first root>/runs/<run key>`; resuming a CLI session reuses the folder it ran in. Only the first root is used for runs. |
| `allowBypass` | `true` or `false`, default `false` | Lets harnesses with **Bypass permissions** run on a bare install. Without it, such a session is refused there with `bypassPermissions is not allowed by this runner's config (allowBypass)`. A container runner ignores it and allows bypass mode, since its worker container is the sandbox. |
| `modelKeys` | `{ "anthropic": "…", "openai": "…" }` | The container runner's model keys. Set them with `dispand-runner model-key`, not by hand. |
| `keepRunsDays` | Whole number of days. Absent or `0` means off, the default | Removes the run folders nobody used for that many days. See below. |
| `mcpServers` | Object of up to 100 named servers | The MCP servers this machine runs for Dispand's runner tools. See below. |
| `allowedPlugins` | List of up to 100 records | The plugin servers this machine allows. Written by `allow-plugin`. |
| `pluginTargets` | `"managed"` or an object | Bare installs only: turns on native plugin management. Absent or `{}` means off. |
| `workerLimits` | Object, optional | Container runner only: what each session's worker may use. See below. |
| `personalInternet` | `true` or `false`, default `false` | Container runner under gVisor only: the commands of each session on a person's own Claude or Codex subscription run in a second worker beside its own, with the internet access of the workspace's sessions. Each worker gets `workerLimits`. See [Internet access](subscriptions.md#internet-access). |
| `token`, `runnerId` | Strings | Written by `pair`. Do not edit. |

The runner refuses to start when a root contains, or sits inside, its own configuration folder, the CLIs' configuration (`~/.claude` or `$CLAUDE_CONFIG_DIR`, `~/.claude.json`, `~/.codex` or `$CODEX_HOME`), or the state folder. Do not use your home folder (`~`) as a root. The message reads `root <path> must not contain or be inside <path>`. `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, when set, must exist.

### `keepRunsDays`

Every new session gets a run folder of its own, and a finished conversation's folder stays until cleanup removes it. Cleanup is off until you set `keepRunsDays`; 90 is a sensible value. With it set, the runner removes what nobody used for that many days, once a day. The first removal comes a day after it starts, so a runner restarted every day removes nothing:

```json
"keepRunsDays": 90
```

- **What goes.** The run folder `<first root>/runs/<run key>` with everything in it, the transcripts a container runner keeps beside it (`<first root>/cli/<run key>`), and the runner's own records of its CLI sessions. On a bare install, the transcripts Claude Code and Codex keep in their own folders (`~/.claude`, `~/.codex`) stay.
- **How age is counted.** From the end of the last session that used the folder, never from the dates of its files. A folder a session is using is never removed. When the runner does not know that time, because the folder is from before this version, the runner was killed during a session, the time could not be saved or the machine's clock was behind, the folder counts as used when the runner next checks it with a right clock, so it stays for a whole period from then.
- **When it is on.** Only when you add the key: pairing a machine never writes it. Pairing again over an existing `config.json`, and updates, keep the key as it is.

Dispand cannot change it. Restart the runner after you set it.

When it removes something, the log says how much:

```text
Cleanup: removed 4 run folders unused for 90 days (2.3 GB).
```

While it is off, nothing is removed, and the log says at most once a day what is older than 90 days:

```text
Cleanup is off: 12 run folders (6.1 GB) were last used more than 90 days ago. Set keepRunsDays in config.json to remove them (0 keeps everything).
```

Any other value stops the runner at start with `keepRunsDays must be a whole number of days (0 turns cleanup off)`.

:::caution[Copy what you want to keep]
A removed folder cannot be restored. A conversation whose folder is gone [cannot resume](troubleshooting.md#a-run-folder-was-removed-by-cleanup), and that includes a Job that waited for an answer or an Approval longer than the period.
:::

If you run two runners as one user, give each its own first root. Each removes folders only under its own, but it cannot see that the other runner uses a folder there.

### `mcpServers`

Each entry starts a local MCP server for a **runner tool**:

```json
"mcpServers": {
  "search": {
    "command": "npx",
    "args": ["-y", "@example/search-mcp-server"],
    "env": { "SEARCH_API_KEY": "<your key>" }
  }
}
```

- A name is letters, digits, `_` and `-`, up to 64 characters. `dispand`, `job` and `job_tools` are reserved.
- `command` is required. `args` and `env` are optional.
- In a container runner, the command runs inside the runner's container, which is built on `node:26-slim` with `git` added: `npx` works there, a program the image lacks does not.
- `pollable` is optional. It lists the actions a poll may call besides the ones the server marks read-only and not as reaching the open internet (`openWorldHint`). `"pollable": []` forbids every poll on that server.
- `sandbox` is optional, for a container runner under gVisor: `"sandbox": { "image": "<name>@sha256:<digest>" }` runs the server in a container of its own from that image, with `command` as the image's entrypoint. That container gets an empty folder in memory (256 MB), the server's own `env`, the public internet over https (port 443) and nothing else: none of your runner's files, no local network, no model key. In a chat, it also reaches `http://localhost:<port>` and `http://127.0.0.1:<port>`, which go to that chat's own container (for a browser opening the app the agent runs there, a server listening on `0.0.0.0`), only for requests that Chromium marks as the agent's own navigation or the app's own (a program that doesn't send that mark gets a refusal); when the runner only lists the server's actions, those addresses are refused like any other. When it fails to reach an address, the agent is told that the runner refuses private addresses and plain http, so it can explain why. It has at most 1.5 GiB of memory, 512 processes, and 256 MB in that folder and 512 MB in each of its temporary folders, whatever `workerLimits` says; polls never call it. The runner downloads the image when it starts: until then the tool answers `this runner tool's image isn't ready yet: the runner is pulling it, try again in a few minutes`. On a runner without gVisor, a chat that uses it stops with `this runner tool runs only in a worker of its own under gVisor, on the container runner: this runner doesn't run gVisor, so it can't offer it`.
- The runner reports the names to Dispand, never the commands or `env`. These are the only commands it starts for a session's tools.
- After you add one, restart the runner. Then in Dispand open the account menu, then **Plugins**, then the **Tools** tab, choose **Add runner tool**, and pick the runner and the server. See [Tools](../tools/tools.md).

### `workerLimits`

Each session in a container runner runs in a worker container of its own, with these limits:

```json
"workerLimits": { "memory": "4g", "cpus": 2, "pids": 4096, "tmpfs": "1g" }
```

| Key | Default | What it limits |
| --- | --- | --- |
| `memory` | `"4g"` | The worker's memory, files in its temporary folders included. A size: digits and `b`, `k`, `m` or `g`. |
| `cpus` | `2` | How many CPUs it may use, never more than the machine has. Decimals are allowed, from `0.01`. |
| `pids` | `4096` | How many processes and threads it may run at once. At least 64. |
| `tmpfs` | `"1g"` | The size of each temporary folder (`/tmp` and each CLI's home). |

Set only the keys you want to change. A re-pair keeps them. Docker applies these limits through the host's cgroups: rootless Docker applies them only with cgroup v2 and systemd delegation, and otherwise starts the worker without them. The runner does not check that they apply. The run folder and transcripts are on the runner's volume and share its disk, with no limit of their own. The defaults leave room for Claude Code or Codex and an ordinary build. Each session has its own limits: on a machine that runs several sessions at once, keep their total within the machine's memory.

When a session reaches its memory limit, the process that uses the most memory is usually the one stopped. When that is a build or a test run, the command fails as killed and the agent reads it. When it is Claude Code or Codex itself, the session ends with `Claude Code was stopped by its worker, most likely past the runner's memory limit for a session (workerLimits)`, or the same for Codex. Raise `memory`, restart the runner and try again. Past `pids`, new processes fail to start; past `tmpfs`, writes to that folder fail as out of space.

### `allowedPlugins`

Plugin tools that run a server on the runner must be allowed on the machine first. The tool's page shows a command to run on the runner:

```sh
dispand-runner allow-plugin <tool id> <name>@<digest>
```

It downloads the plugin's files, checks the name and digest, prints the launch entry and writes the record only after you type `yes`. Restart the runner afterwards. A plugin update that changes any file or the launch entry needs a new `allow-plugin`. See [Plugins](../tools/plugins.md).

## Edit the configuration in the container

Edit the file with Node, which the image includes. For example, to forbid every poll on a server you listed under `mcpServers` as `search`:

```sh
sudo docker exec dispand-runner node -e 'const fs=require("fs"),f="/var/lib/dispand-runner/.config/dispand-runner/config.json",c=JSON.parse(fs.readFileSync(f,"utf8"));c.mcpServers.search.pollable=[];fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")'
sudo docker restart dispand-runner
```

On a bare install, edit the file with your editor, then restart the service:

```sh
systemctl --user restart dispand-runner
```

## The `dispand-runner` command

In a container runner, run each command as `sudo docker exec -it dispand-runner dispand-runner <command>`. Drop `sudo` where your user runs Docker directly. If a Docker Compose setup's container has another name (its `compose.yaml` sets no `container_name`), run `docker compose exec runner dispand-runner <command>` in the folder of its `compose.yaml`.

A bare install has no `dispand-runner` command on the path. By default the service runs `node ~/.local/share/dispand-runner/main.mjs run --config ~/.config/dispand-runner`. `XDG_DATA_HOME` and `XDG_CONFIG_HOME` in the installer's shell change those paths, and `systemctl --user cat dispand-runner` shows the ones in use. The same `main.mjs` takes the commands below.

| Command | What it does |
| --- | --- |
| `pair --server <url> --root <dir>` | Shows a link and a short code, waits while a manager approves the machine in Dispand, shows who approved it and for which workspace, and once you confirm, collects its token and writes the configuration. `DISPAND_PAIR_CONFIRM=1` reads the answer from stdin when it is not a terminal. The code expires after 10 minutes. Repeat `--root` for more roots. See [Add a runner](add.md). |
| `run` | The service itself. On SIGTERM or SIGINT it stops its CLIs without reporting errors, saves its backlog and exits within 10 seconds. Dispand resumes the sessions when the runner is back. |
| `model-key anthropic` or `openai` | Sets, or with an empty key removes, a model key. Reads it from stdin or `DISPAND_MODEL_KEY`. Restart afterwards. See [Model keys and machine logins](credentials.md). |
| `sign-in codex [-- <flags>]` | Signs the runner's own Codex in to a ChatGPT subscription. Flags after `--` go to the login, such as `--device-auth`. |
| `sign-in claude-code` | With stdin and stdout on a terminal, shows Claude's own sign-in (`claude setup-token`) and keeps the token it prints. With `--paste`, stdin or `DISPAND_CLAUDE_TOKEN`, stores a token from `claude setup-token` instead. `claude` works as an alias. |
| `enroll codex` or `claude-code` | Confirms an enrollment challenge. Reads it from stdin or `DISPAND_ENROLLMENT_CHALLENGE`. See [Use your Claude or ChatGPT subscription](subscriptions.md). |
| `allow-plugin <tool id> <name>@<digest>` | Allows a plugin's server on this machine. |
| `native-plugins` | Bare install: sets `pluginTargets` to `"managed"`, which installs nothing new. |

Every command takes `--config <dir>` to name the configuration folder. Secrets are never accepted on the command line, only from stdin or the environment variable. A secret typed or pasted in a terminal the command is attached to (`docker exec -it`) is not shown on screen; one you pipe in is shown by the terminal where you type it, so hide it there (`read -s`).

## Environment variables around a container runner

| Variable | Effect |
| --- | --- |
| `DISPAND_HOST_ADDRESSES` | The machine's own addresses, when Docker's network is not the machine's (rootless Docker, Docker Desktop). Without them the runner refuses every session. |
| `DISPAND_STATE_VOLUME` | The volume that holds the runner's state. Default `dispand-runner`. An absolute path names a bind mount's host folder. The run root must be inside `/var/lib/dispand-runner`. |
| `DISPAND_RUNNER_IMAGE` | Read by `cloud-init.sh` and `compose.yaml` to pin the image (without it they run `latest`). Not read by the runner. |
| `NPM_CONFIG_REGISTRY` | A mirror of the npm registry, used to install Claude Code. No setup target sets it: add it to the container's environment yourself. |
| `DISPAND_MACHINE_NAME` | The machine's name that pairing shows on the approval page. Default: the host name, which in Docker Compose is the container's id, so its commands set it in `.env`. |
| `DISPAND_PAIR_CONFIRM` | `1`: `pair` asks for its confirmation on stdin even when it is not a terminal, for a script that relays your terminal. |
| `DISPAND_PAIR_APPROVER` | The email of the person expected to approve this machine's pairing. Set, the pairing is saved only when they approved it, and nothing is asked. For a machine paired with no terminal to confirm on. In a container, pass it to the pair command (`docker exec -e DISPAND_PAIR_APPROVER=<email> …`) or add it to the container's environment. |
| `DOCKER_GID` | In `compose.yaml`, the group ID of `/var/run/docker.sock`. |
| `DISPAND_RUNNER_DRAIN` | `1`: when the runner is stopped, it first finishes its work: it takes no new session, lets running turns go on for up to 5 minutes, then pauses them at a safe point (no tool call running), and stops at most 2 minutes after that. Sessions continue once it is back. Give the container a stop timeout of at least 8 minutes (`--stop-timeout 480`, `stop_grace_period: 8m`), or it is killed midway. Stopping it a second time stops it at once. Without it, the runner stops within 10 seconds and its running turns are cut. |

## Logs

- Container runner: `sudo docker logs dispand-runner`.
- Bare install: `journalctl --user -u dispand-runner`.

Each session logs one line when its CLI starts and one when it ends, with its session ID, run key, harness and outcome (`succeeded`, `failed`, `stopped`, `aborted` or `exited`). A failed session also logs what failed, in the error's own words. Prompts and results are never logged. The details stay in this log: Dispand receives only a generic sentence.
