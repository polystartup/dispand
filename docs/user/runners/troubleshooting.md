---
title: Troubleshooting runners
description: Symptoms, causes and fixes for runners that stay offline, are refused as outdated, refuse sessions, miss a model key or fail to pair.
sidebar:
  order: 18
---

Start with the runner's own log. It names most causes.

- Container runner: `sudo docker ps` to see that the container runs, then `sudo docker logs dispand-runner`.
- Bare install: `systemctl --user status dispand-runner` and `journalctl --user -u dispand-runner`.

Dispand receives only a short sentence about a failure, such as `the session couldn't start on this runner: the runner's log says why`. The details are in the runner's log on the machine.

## The runner shows Offline

The machine is off, the runner stopped, or it cannot reach Dispand. In a chat, an agent on an offline runner says it works through a runner that isn't connected. Jobs for that runner wait and start when it reconnects. They do not fail.

1. Check the machine is on and online.
2. Check the runner runs (see above) and read its log. Lines to look for:
   - `dispand-runner: disconnected (<code> <reason>), retrying in <n> ms`: it keeps retrying, after a random wait that grows up to 30 seconds.
   - `dispand-runner: nothing from Dispand since the last ping, reconnecting`: the connection went silent.
   - `dispand-runner: connection error: …`: when Dispand refused the connection, the message ends in the HTTP status it answered, such as `401` or `426`.
3. Start the runner again if it stopped: `sudo docker start dispand-runner`, or `systemctl --user start dispand-runner`.

:::self-hosted
If the runner reaches Dispand's address but never stays connected, check your reverse proxy. It must support WebSockets on `/runner/ws`, pass the `Authorization` and `Dispand-Protocol` headers, and allow reads longer than 30 seconds. A runner pings every 25 seconds or so. See [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md).
:::

:::hosted
Log lines such as `disconnected (4002 handed off)` or `disconnected (1013 handed off)`, or connection errors ending in `503`, are normal. They happen when app.dispand.com moves your runner's connection, for example during an upgrade. The runner reconnects within about a second. Worry only if it stays offline.
:::

## Needs an update (426 or 400)

The runner's protocol does not match your Dispand. The log shows `connection error: … 426` for a runner that is behind, and a 400 for one that is ahead. Open the account menu, then **Harnesses**, then the **Runners** tab, and run the commands in the banner there: see [Update a runner](update.md). If the 400 persists on the image the banner names:

:::self-hosted
Check that your reverse proxy passes `/runner/ws` and the `Dispand-Protocol` header: see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md).
:::

:::hosted
Write to support with the runner's name and the log line: see [The hosted service](../reference/hosted-service.md#support).
:::

## 401 at every reconnect

The runner was deleted in Dispand. Create a new runner with **Add runner**, pair it, and restart the container (`sudo docker restart dispand-runner`) or the service. On a bare install, delete `~/.config/dispand-runner/config.json` first.

## Pairing never finishes

See [Add a runner](add.md#when-pairing-fails). The usual causes: the code expired (10 minutes) before a manager approved it, the server address is not `https://`, or the machine cannot pull the runner image yet.

## Every session is refused (container runner)

The sandbox self-test failed, did not run, or the runner cannot learn the machine's addresses. The log says which:

- `dispand-runner: this host failed the sandbox self-test (…): every session is refused`. The names in parentheses are the failed checks.
- `dispand-runner: the sandbox self-test didn't run, every session is refused: …`.
- On rootless Docker or Docker Desktop, `DISPAND_HOST_ADDRESSES` is missing. See [Docker Compose](docker-compose.md).

Dispand shows `this runner image starts no session, CLI or tool until its sandbox is available`. The check runs at each start. When the names are `host-addresses` or `probe-worker`, or the disk is full, it couldn't run, and the runner tries again every 30 seconds. After you fix any other cause, restart the runner. If you changed its container's environment, recreate the container. See [Sandbox and what a runner may do](sandbox.md).

## A Codex session is refused under runc

`this runner's host has no gVisor: it runs only Claude Code and restricted Jobs there, not this Codex session`. Install gVisor (`runsc`) on the machine and register it with Docker, then restart the runner. Runners set up with `cloud-init.sh` already have it.

## A Job is refused because of a private runner or key

`This agent's model runs on a private runner or key, which serves only its owner's own work. Choose another model for the agent, or another runner.` A private runner or model key runs only its owner's own work: their chats they haven't shared, with what those chats consult, and the Jobs of their private triggers. A Job someone started by hand on a button open to the workspace, a shared chat, or anyone else's work doesn't run there, the owner's included. Stem runs only on a runner and key open to the workspace. Put the agent on a harness open to the workspace. An agent that picks its model by a rule passes over a private one for the next it matches.

## The model key is missing

`<runner> has no <provider> model key, which every run there needs except a subscriber's own work, run on their subscription: set it with dispand-runner model-key <provider> on that runner.` Run it, then restart the runner: see [Model keys and machine logins](credentials.md).

`The CLI on <runner> runs only its subscriber's own work: …` means a subscription is enrolled there and no model key exists. Set the key for the other work.

## A Job is refused because of the runner's owner

`This agent's model runs on a runner whose owner can't open what this work uses: its agent, its trigger (a chat's included) or another restricted item. It can't run there. Choose another model for the agent, or another runner.` A runner runs only work whose agent, trigger and other restricted items the person who paired it can open: a private agent or a private trigger of someone else's, a chat's own trigger included, doesn't run there, even on a runner open to the workspace. A chat opened while its agent was private keeps a private trigger, even once the agent is shared. Put the agent on a harness of a runner its owner paired, or on a model key. An agent that picks its model by a rule passes over such a runner for the next one it matches.

A poll that calls a tool on a runner says `This tool runs on a runner that can't serve this poll` when the runner is private, or when the person who paired it can't open the poll's agent or trigger. Move the tool to another runner, or poll another tool.

## A CLI is too old or missing

- `<CLI> on <runner> is too old: update it to <minimum> or later there, then refresh the CLIs in runner settings.` On a bare install, update the CLI and choose **Refresh CLIs**. A container runner needs a newer runner image: see [Update a runner](update.md).
- `Codex isn't installed on <runner>.`
- At start, the runner's log says `dispand-runner: Claude Code <version> found, ≥ <minimum> required: sessions will be refused`, or `dispand-runner: Codex ≥ <minimum> required (found <version>): update codex on this machine`. The minimums are in [Update a runner](update.md#minimum-cli-versions).

## Claude Code fails right after setting up a container runner

The runner installs Claude Code at its first start, from the npm registry. Until that finishes, Claude Code sessions fail and Codex sessions run. The log says `dispand-runner: can't install Claude Code, its sessions will fail until it is: …` when it fails. Make sure the machine can reach the npm registry (or set `NPM_CONFIG_REGISTRY` to a mirror in the container's environment), then choose **Refresh CLIs** on the runner. The install is tried again at each refresh.

## The model key is refused

`The <provider> API refused the model key of <runner>: …`. The key is mistyped, revoked or for another provider. The step fails at the provider's first refusal, without retries. Set the key again with the command in the message, restart the runner, then start the work again. For a runner that `npx dispand runner` made in a VM, use [the commands that run inside it](add-a-runner-on-a-mac.md#set-or-change-the-model-key). See [Set a model key](credentials.md#container-runner-set-a-model-key).

## Codex says it is not signed in

On a bare install, `Sign in to Codex on <runner>: run codex login there, then refresh the CLIs in runner settings.` On a container runner, a Codex harness needs the OpenAI model key instead: `dispand-runner model-key openai`.

## A session stops on Dispand's own connector

`The MCP server <name> is Dispand's own connector, which no session may load`. The runner leaves Dispand's connector out of every session, because it would act with your sign-in in every Job on that machine, but this one couldn't be left out. Remove that server, or the plugin that brings it, from the Claude Code or Codex configuration of the user the runner runs as. Don't add any Dispand connector there: use it from your own account on another machine.

## Bypass permissions is refused

`bypassPermissions is not allowed by this runner's config (allowBypass)`. Set `allowBypass` to `true` on the machine and restart: see [Runner configuration](config.md#edit-the-configuration-in-the-container).

## An answer may already have been acted on

When a session is lost (its runner restarted, or its sandbox ended) after you answered one of its questions or approvals, a new session goes on with your answer. If the lost one had already been given that answer, the chat and the Job's page show `The agent’s session was lost after it got your answer: what you allowed may already have been done`. The agent is told the same, and to check before doing it again, so an email it was allowed to send is not sent twice without a check. Your answer is never asked again.

What the lost session had finished answering stays out of the new one: it resumes with its history and isn't told those messages or answers again. A message it had received but not finished answering goes again, and the agent is told it may already have it and to check before doing it again. If its history can't be resumed, the next session starts fresh and is told the whole conversation.

A question or approval the lost session was still waiting on when it was lost doesn't hold up the new one. The agent is told that nobody answered it and to do the same again if it still needs to, which opens a new question or approval for you. The old one closes when the new one opens. If you answer the old one first, your answer reaches the agent as a message. An answer from another agent the lost session consulted still comes, and the agent waits for it.

## A conversation cannot resume

`can't resume: this runner no longer has the run's folder: the runner's log says why`. The run's folder was removed on the machine, and the step fails. In a chat, your next message starts a fresh session, which is told the conversation so far.

`the run's folder can't be used on this runner: the runner's log says why`: the folder failed the runner's checks. The log names the cause.

## A run folder was removed by cleanup

The log says `Cleanup: removed 4 run folders unused for 90 days (2.3 GB).` Someone turned cleanup on by setting [`keepRunsDays`](config.md#keeprunsdays) in the runner's `config.json`: it is off by default. The runner then removes the folders nobody used for that many days, and they cannot be restored. Continuing such a conversation says `can't resume: this runner didn't run that CLI session in that folder`. In a chat, your next message starts a fresh session, which is told the conversation so far.

A Job that waits longer than that for an answer to a Question or for an Approval loses its folder too, because the runner cannot see that a Job waits. Its next step then fails with the same message. If your Jobs wait that long, set a higher `keepRunsDays`, or `0` to keep every folder, then restart the runner.

`Cleanup: couldn't remove everything of 1 run folder, trying again at the next sweep.` means the runner's user may not delete some of its files. Delete that folder on the machine yourself.

`this run's folder is being removed: try again` means a session was about to start while cleanup was removing that run's old folder. Try again: the removal is usually over in a few seconds.

## A session is refused because its use cannot be saved

`can't start: this runner can't save when its run folders were last used (its log says why). Free some space, then try again before you restart the runner.` The runner starts or resumes a session only once it has saved that the run folder is in use, so cleanup never removes a folder used since. Its log gives the cause, such as `ENOSPC` for a full disk. Free some space, or let the runner's user write its state folder, then try again before you restart the runner: the conversation is still there. After a restart, the runner no longer knows you tried, and if the folder was already unused for longer than [`keepRunsDays`](config.md#keeprunsdays), cleanup can remove it a day later.

## The runner stops at start on `keepRunsDays`

The log says `keepRunsDays must be a whole number of days (0 turns cleanup off)`. Correct that value in the runner's `config.json`: see [Runner configuration](config.md#keeprunsdays).

## Dispand is unreachable for a long time

The runner keeps events it could not send. Past 20,000 events or 32 MiB, every running session ends with `Dispand unreachable: the runner's backlog is full`, and none starts until the backlog drains below half. Restore the connection and the runner catches up.

## The runner's disk is full

The sessions already running go on: the runner keeps their events in memory, and sends them to Dispand as before. No session starts until the runner can write again: a new one ends with `this runner can't keep a new session's events: its disk is full, or Dispand was unreachable and its backlog is full. Try again later`. The runner's log says `can't write` with the file's name. Free space on the machine, for example by removing old run folders. The runner tries again every 5 seconds and needs no restart, but events Dispand hasn't received yet are lost if it stops before then.

A container runner with gVisor that starts on a full disk stays offline until there is room. Its log says `no room to start a worker under gVisor`. Free space, and it connects by itself.

## The model list fails on a CLI harness

The CLI harness form says `Could not list models. Use “Custom model…” to type an ID.` The runner is offline, or its CLI could not list its models. Choose **Custom model…** and type a model ID.

## Update runner did not work

See [Update a runner](update.md#update-a-bare-install): read `journalctl --user -u dispand-runner-update`, then choose **Update runner** again.

## Delete fails

`A harness uses this runner. Delete or move the harness first.` See [Manage runners](manage.md).
