---
title: Update a runner
description: Why a runner must match its Dispand version, how Dispand flags a runner that needs an update, the commands to run for each setup, and minimum CLI versions.
sidebar:
  order: 14
---

A runner and its Dispand must speak a compatible protocol. When Dispand is upgraded, runners may need an update too.

## How the protocol check works

Each Dispand version accepts runners whose protocol version lies between an oldest version it still serves and its own. It refuses the others when they connect:

- A runner older than that range gets HTTP 426 (`update the runner`).
- A runner newer than Dispand gets HTTP 400.

A refused runner keeps retrying, and no session reaches it until it speaks a version Dispand takes. Its pairing and settings are kept, so you do not pair it again. On the 426 case, the runner's log says what to do:

- Container runner: `Dispand needs another runner image, run the one Harnesses › Runners names (the commands that recreate this container are there)`.
- Bare install: `Dispand needs a newer runner, update it with install.sh --update (the command is in Harnesses › Runners)`.

In these lines, Harnesses › Runners means the account menu, then **Harnesses**, then the **Runners** tab.

Managers and the organization owner can see which protocol each side speaks: open the account menu, then **System** (see [System](../workspace/system.md)). It shows `This server speaks runner protocol <n>.`, and per runner `Last recorded protocol <n>` or `Never connected`.

## How Dispand tells you

On the **Runners** tab, a runner's status is **Online**, **Offline** or **Needs an update**. The page refreshes every few seconds. A banner on the **Harnesses** and **Runners** tabs names each runner that needs an update:

- Behind: `The runner <name> needs an update before it can connect. Its pairing and settings are kept.`
- Ahead: `The runner <name> is newer than this Dispand and can't connect: run the version built for this Dispand, or update Dispand. Its pairing and settings are kept.`

The banner shows the image built for your Dispand and the commands that run it, for Docker Compose and for a machine set up by `cloud-init.sh`. For a runner Dispand does not know to be a container runner, it also shows the `install.sh --update` command. Copy them from there: they carry the exact image for your Dispand.

:::self-hosted
Update Dispand first, then each runner. A runner whose protocol is newer than your Dispand usually means you are running the `latest` image against an older Dispand. Run the image the banner names instead. See [Upgrade](../self-hosting/upgrade.md).
:::

:::hosted
Dispand upgrades app.dispand.com on its own schedule. After an upgrade that no longer accepts your runner's protocol, the runner shows **Needs an update** until you run the commands shown. Only the **Harnesses** and **Runners** tabs show it: the Inbox doesn't tell you, and Jobs for that runner, scheduled ones included, wait until it is updated.
:::

## Update a container runner

Run the image the banner names, which is built from the exact version of your Dispand (`ghcr.io/polystartup/dispand-runner:sha-<first 7 characters of the commit>`). The volume keeps the pairing, the model keys and subscription sign-ins, so nothing is paired again.

**Docker Compose**, in the folder of its `compose.yaml`: the banner shows a command that pulls the image, tags it `latest`, records it as `DISPAND_RUNNER_IMAGE` in `.env` and recreates the container:

```sh
docker pull <image> && docker tag <image> ghcr.io/polystartup/dispand-runner:latest && printf '\nDISPAND_RUNNER_IMAGE=%s\n' <image> >> .env && DISPAND_RUNNER_IMAGE=<image> docker compose up -d --pull never -t 480
```

A `compose.yaml` from before the runner drained has neither its stop timeout nor `DISPAND_RUNNER_DRAIN`: add them to the `runner` service once (or take the current [`compose.yaml`](https://github.com/polystartup/dispand/blob/main/deploy/runner/compose/compose.yaml)), else each update cuts running turns:

```yaml
    stop_grace_period: 8m
    environment:
      DISPAND_RUNNER_DRAIN: "1"
```

**A machine set up with `cloud-init.sh`** (Any Linux VM, AWS, Azure, Google Cloud, Oracle Cloud, DigitalOcean, Linode): the banner shows one command that downloads the script of your Dispand's version, pulls and tags the image, stops and removes the old container and runs the script again with the new image. It is safe to run again if it was cut short.

**A container you started with `docker run`**: pull the image, run `docker stop -t 480 dispand-runner`, remove the container, and run it again with the same volume and options (with `--stop-timeout 480 -e DISPAND_RUNNER_DRAIN=1`).

The runner finishes its work before it stops, so the commands can take up to 8 minutes: it takes no new session, lets running turns go on for up to 5 minutes, then pauses each at a safe point (once no tool call is running), and stops at most 2 minutes after that: a tool call still running then is stopped, and whether it took effect is unknown. With nothing running it stops at once. Sessions continue where they stopped once it is back, on the new version. Work for that runner waits meanwhile. If it is killed before that, it loses output it had not saved, and a tool call it was running may or may not have happened.

A runner set up before this change stops within 10 seconds, its running turns cut, until its first update recreates its container.

:::note
Container runners have no **Update runner** button. They always update with the commands in the banner.
:::

## Update a bare install

If the runner was installed with `install.sh` as a systemd user service, you can update it two ways.

**From Dispand.** On the **Runners** tab the runner shows **Update available** when its build differs from the one your Dispand serves. Open it and choose **Update runner**. The sheet says `A runner update is available. The runner will restart; running sessions resume afterwards.` The runner first finishes its work, as a container runner does (above). While it runs it says `Updating runner… It will reconnect when ready.`, and the list shows **Updating…**. Only managers and the organization owner can request an update.

If the update fails or the runner does not reconnect, the sheet says `The update failed or the runner did not reconnect. You can retry.` If the new version can't be put in place, for example because the disk is full, the runner keeps the one it has: free some space first. Choose **Update runner** again. If it keeps failing, read the log on the machine:

```sh
journalctl --user -u dispand-runner-update
```

The update runs the installer in a separate systemd unit named `dispand-runner-update`. The runner checks for a request every 5 seconds, and the update is treated as failed after 11 minutes, as the runner first finishes its work (up to 8 minutes). This channel is independent of the session protocol, so a runner refused as outdated can still update this way.

**On the machine:**

```sh
curl -fsSL https://dispand.example.com/runner/install.sh | sh -s -- --update
```

Use your own Dispand's address. This keeps `config.json` byte for byte, keeps the unit's `CLAUDE_CONFIG_DIR` and `CODEX_HOME` unless your shell sets them (a value set in your shell replaces the unit's, so unset them first to keep the saved ones), replaces the runner's code and restarts it. It prints `Dispand runner updated and restarted (systemctl --user status dispand-runner).` See [Bare install](bare-install.md).

:::self-hosted
Update requests are held in the Dispand server's memory: if it restarted before the runner picked yours up, choose **Update runner** again.
:::

:::hosted
An **Update runner** request may not go through while app.dispand.com is being upgraded. Request it again once the upgrade has finished.
:::

## Minimum CLI versions

The runner refuses sessions on a CLI that is too old, and the **Runners** tab says so on the runner (`<CLI> <version> (too old: needs <minimum> or later)`).

| CLI | Minimum |
| --- | --- |
| Claude Code | 2.1.248 |
| Codex | 0.166.0 |
| Codex for restricted sessions (Stem settling a plugin update's conflicts) | 0.167.0 |

The container runner installs Claude Code itself and ships Codex. For a bare install, update the CLI on the machine and choose **Refresh CLIs** on the runner. A failing step names the fix: `<CLI> on <runner> is too old: update it to <minimum> or later there, then refresh the CLIs in runner settings.`
