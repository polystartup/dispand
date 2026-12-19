---
title: Any Linux VM
description: Set up a runner on any Debian or Ubuntu VM with cloud-init.sh, as cloud user data or by hand, then pair it.
sidebar:
  order: 3
---

This is the base setup that most other targets reuse. A Debian or Ubuntu machine (amd64 or arm64) runs `cloud-init.sh`, which installs Docker and gVisor and starts the runner as a container named `dispand-runner`. Use it on any cloud that runs cloud-init, on a VM you host yourself, or on a machine you reach over SSH.

Open the account menu, then **Harnesses**, then the **Runners** tab, and choose **Add runner** (see [Add a runner](add.md)). Under **1. Set up a machine**, pick **Any Linux VM**.

## What the script does

`cloud-init.sh` must run as root on Debian or Ubuntu. It refuses to run as another user or on another distribution. It:

1. Installs Docker from Docker's official repository, unless `docker` is already on the machine.
2. Installs gVisor (`runsc`) from gVisor's official repository, unless `runsc` is already there, and registers it with Docker.
3. Starts the supervisor as the `dispand-runner` container with `--restart always`. Its state (pairing, CLI logins, model keys) is the `dispand-runner` Docker volume.
4. Prints the pairing commands.

Running the script again changes nothing. At its first start, the supervisor installs Claude Code from the npm registry onto the volume: no image holds it.

The script and the templates hold no secret and no address of your Dispand. User data can be read back through a cloud provider's API and a link lands in browser history, so you pair the runner afterwards, in an SSH or console session.

:::caution[Keep other workloads off this machine]
The supervisor gets the Docker socket, which is root on this machine, and its group, so that it can start one worker per conversation. The workers never get it. They also never reach the machine's own addresses: the supervisor reads those at each check, so an address the machine gains later is refused too.
:::

## Choose the runner image

Run the image the Add runner sheet names. It is built from your Dispand's own commit, `ghcr.io/polystartup/dispand-runner:sha-<first 7 characters of the commit>`. A runner and its server must speak a protocol your Dispand accepts, and `latest` follows `main`, so it can be ahead of your Dispand. Without an image, the script runs `latest`.

Give the image to the script in one of these ways:

- The `DISPAND_RUNNER_IMAGE` environment variable.
- The file `/etc/dispand-runner/image`, which a cloud-init seed can write.

The image runs next to the Docker socket. Give only `ghcr.io/polystartup/dispand-runner` or an image you build yourself from it.

If the image is not published yet when the script starts, because Dispand is published a few minutes before its runner image, the script retries the pull for up to 5 minutes.

## Set it up

The sheet shows two ready-to-copy values, with your image filled in.

**User data** is the text to give a new VM as its user data:

```sh
#!/usr/bin/env bash
set -euo pipefail
curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/cloud-init.sh | DISPAND_RUNNER_IMAGE=<image> bash
```

**Command to run on the VM** sets up a machine that already exists:

```sh
curl -fsSL https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/cloud-init.sh | sudo env DISPAND_RUNNER_IMAGE=<image> bash
```

Dispand fills `<commit>` with its own commit, so a later change to `main` never reaches what you set up. Copy the text from the sheet rather than from this page, and keep its `DISPAND_RUNNER_IMAGE`: without it the script runs `latest`, which can be ahead of your Dispand.

Wait for cloud-init to finish, which takes a few minutes. `cloud-init status --wait` tells you when it is done.

## Pair it

Once the machine is up, pair the runner from an SSH or console session on it, as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. To use a subscription instead of a model key, see [Use your Claude or ChatGPT subscription](subscriptions.md).

## Update or remove it

When your Dispand no longer accepts the runner's protocol, or the runner is newer than your Dispand, the runner can't connect. Open the account menu, then **Harnesses**, then the **Runners** tab: a banner there gives the command for a machine set up by `cloud-init.sh`. It runs the script again with the image built for your Dispand, and the volume keeps the pairing and the model keys. See [Update a runner](update.md).

To remove the runner:

```sh
sudo docker rm -f dispand-runner && sudo docker volume rm dispand-runner
```

Then delete the runner in Dispand (see [Manage runners](manage.md)).

## Errors you may meet

- `cloud-init.sh: run it as root` or `cloud-init.sh: Debian or Ubuntu only, not <id>`: run the script as root, on Debian or Ubuntu.
- `the pairing code is unknown, used or expired: create a new one in Dispand`: see [When pairing fails](add.md#when-pairing-fails).
- The runner never comes online: see [Troubleshooting runners](troubleshooting.md).
