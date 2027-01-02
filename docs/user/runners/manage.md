---
title: Manage runners
description: Rename a runner, refresh its CLIs, check its disk, move its harnesses to another runner, or delete it. Where each action is and what it does.
sidebar:
  order: 15
---

Open the account menu, then **Harnesses**, then the **Runners** tab, and choose a runner. The sheet titled **Edit runner** holds everything below. Every member can open a runner they see and its CLIs and disk. Renaming and deleting a Workspace runner, and moving any runner, are for people with **Manage runners**; you rename and delete your own Private runner yourself.

The runners list shows each runner's name with **Private** or **Workspace**, **Paused** for a Private runner whose owner is Read-only, `Registered by <name>` to managers and the organization owner, its status (**Online**, **Offline** or **Needs an update**), the CLIs it reports, `Disk almost full: <size> free` when less than 10 % of its disk is free, **Subscription enrolled** when someone's subscription is enrolled on it, **Sign-in needed** when an enrolled subscription needs a fresh sign-in, and **Update available** or **Updating…** for a bare install that can update from Dispand.

## Who it serves

The sheet's access line says whether the runner is Private or Workspace. Choose **Change** to open its **Who has access** dialog and switch it: making it Workspace takes **Manage runners**. The sheet also says `Whoever holds this machine can read everything that runs on it.` See [Private and Workspace runners](index.md#private-and-workspace-runners).

A paused runner says `Its owner is Read-only: it serves nothing until they work in this workspace again.`

## Rename a runner

Change **Runner name** (up to 100 characters) and choose **Save**. **Cancel** closes the sheet. Renaming does not affect pairing. The [Audit](../workspace/audit.md) records `Runner renamed`, with the runner but not its names.

## Refresh CLIs

The runner reports the CLIs it finds when it starts and when you ask. Choose **Refresh CLIs** after you install a CLI, change its login, or when Claude Code was still installing on a container runner. The button reads **Checking CLIs…** while it works, and it is available only while the runner is online.

The summary line shows each CLI with its version, as `Claude Code <version>` and `Codex <version>`. It can also show:

- `<CLI> <version> (too old: needs <minimum> or later)`: update the CLI. See [Update a runner](update.md#minimum-cli-versions).
- `Codex <version> (not signed in)`: on a bare install, run `codex login` on the machine. See [Model keys and machine logins](credentials.md).
- `<CLI> <version> (no <provider> key)`: this container runner has no model key for that CLI. Only work on a person's own [subscription](subscriptions.md) runs there. See [Set a model key](credentials.md#container-runner-set-a-model-key).
- `Codex <version> (this runner's OpenAI key)`: the runner holds an OpenAI key, so no Codex login is needed.
- **No CLIs detected** or **No CLI reported yet**.

If the check fails, Dispand says `Could not check the CLIs. Make sure the runner is online and try again.`

## Disk

The **Disk** block shows what the runner last reported about its machine. It reports each time it connects and after each daily cleanup sweep, so the figures can be up to a day old while it stays connected.

- `<free> free of <total>`: the disk that holds the runner's first root, where its sessions work. Sizes are decimal: 1 GB is 1,000,000,000 bytes.
- `Run folders: <size>`: what the sessions' run folders hold, as the last sweep counted them. It reads `Run folders: not measured yet` after the runner starts, until its first sweep has counted them. The CLIs' transcripts are not counted.
- `Run folders unused for <days> days are removed.`: cleanup is on.
- `Cleanup is off: old run folders stay on the machine.`: nothing is removed. To turn cleanup on, set [`keepRunsDays`](config.md#keeprunsdays) in the runner's `config.json`, for example to `90`, and restart the runner.
- `Reported <time>`: the runner isn't connected, and these are its last figures.
- `This runner hasn't reported its disk. Update it to see it.`: the runner is older than this block, or hasn't connected since you updated Dispand. See [Update a runner](update.md).

When less than 10 % of the disk is free, the free line turns red, the block says `Jobs on this runner may fail when the disk is full.` and the runners list shows `Disk almost full: <size> free`. Free some space on the machine, or turn cleanup on.

## Update

When an update is available, the sheet offers **Update runner**. See [Update a runner](update.md).

## Stopping

A runner started with `DISPAND_RUNNER_DRAIN=1` ([Configuration](config.md)) finishes its work before it stops, for an update or a restart. Meanwhile the runners list shows `Stopping…` next to its name, and its sheet has a **Stopping** block: it takes no new work, lets running turns end for up to 5 minutes, then pauses those still running at a safe point. Under **Still running on this runner, or waiting for it**, each Job it still waits for says whether it is finishing its turn, waiting for a tool call to finish, or pausing. A Job paused so says `Paused while its runner restarts; it continues where it stopped`, and continues once the runner is back, told that its turn was paused; work that hadn't started there yet waits for it too.

A workspace owner or manager can click **Stop waiting**: the turns pause now, each once its tool calls have finished. A tool call still running 2 minutes after the click is stopped, and whether it took effect is unknown. The [Audit](../workspace/audit.md) records who stopped waiting, and for which runner.

## Move harnesses to another runner

Use this to retire a machine without recreating harnesses. Under **Move to another runner**, pick the **Other runner** and choose **Move the harnesses**. Dispand asks `Move the harnesses of <from> to <to>?`: choose **Move the harnesses** again, or **Keep them here**.

All of the runner's harnesses move at once. Their agents' next sessions start on the other runner. What still runs on the first runner stays there until it ends. A conversation that was on the first runner moves there whole, and Dispand says so under its last message, for example `<agent> now runs on <runner>. From your next message, the whole conversation goes there.`

The move is refused when:

- you pick the same runner: `Pick another runner to move to.`
- the target has never connected: `<runner> hasn't connected yet: pair it, then move to it.`
- the target cannot run a harness being moved, for example it has not reported that CLI, has no model key for it, or its CLI is too old;
- the target does not report an MCP server that one of the first runner's runner tools uses: add it to the target's `config.json` and restart it;
- a personal subscription is enrolled on the first runner: `A personal subscription is enrolled on this runner. Its subscriber ends it first, then enrolls again on the other runner.`

After a move, check these on the target:

- **Bypass permissions** harnesses need `allowBypass` set to `true` on a bare-install target (a container runner allows them). Dispand lists the harnesses: `Set allowBypass on <runner> for what runs in bypass mode: <names>.` See [Runner configuration](config.md).
- Ordinary Codex chats need gVisor on the target: `Ordinary Codex chats need gVisor on the other runner.`
- The run folders' files stay on the first runner's machine: copy what you need.

Runner tools follow the harnesses when nothing is still using them. Reasons a tool stays behind include: an agent that uses it runs on another runner, a session running there has it, a question about it is open, a Job its poll started is open, or its poll has items waiting. Once that ends, move again. If you choose to move a tool anyway, Dispand drops that poll's progress and its waiting items. Agents then ask again before running the moved tool's actions.

## Delete a runner

Choose **Delete**. Dispand asks `Delete <name>? Its machine is disconnected and has to pair again to come back.` Then choose **Delete runner**, or **Keep it**.

- A runner cannot be deleted while a harness uses it: `A harness uses this runner. Delete or move the harness first.` Move or delete the harnesses first.
- Deleting fails the work that still runs on the runner or waits for it. When there is some, the confirmation says `Work still runs on this runner, or waits for it: deleting it fails that work. Move its harnesses first, and delete it once nothing is left.`
- Deleting revokes the runner's token and closes its connection. A connected runner stops its sessions and CLIs at once; an offline one does so when it next tries to connect. Its open sessions fail with `The agent's runner was revoked.`
- The deletion is recorded in the [Audit](../workspace/audit.md) log.

Deleting does not remove anything from the machine. A deleted runner keeps retrying and gets refused. To clean up a container runner, run `sudo docker rm -f dispand-runner && sudo docker volume rm dispand-runner` there. That deletes the volume, with the runner's pairing, CLI logins, model keys and run folders: copy any files you need first. To reuse the machine, delete the runner here, remove it as above, then follow [Add a runner](add.md) again.
