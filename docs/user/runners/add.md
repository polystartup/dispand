---
title: Add a runner
description: Set up a machine, pair the runner by approving it in Dispand and give it a model key so your agents can run Claude Code or Codex on it.
sidebar:
  order: 2
---

Adding a runner has two parts: you set up a machine, then you pair it with your workspace. Anyone who works in the workspace can add a Private runner, which runs only their own work. Only people with **Manage runners** can add one for the whole workspace. See [Private and Workspace runners](index.md#private-and-workspace-runners).

## Before you start

You need a Linux machine you control and can open an SSH or console session on. Each setup target below installs the same container image, `ghcr.io/polystartup/dispand-runner`. It starts on `latest`. When you pair the runner, Dispand names the image built from its own commit: if the runner then shows as outdated, its card in **Harnesses**, then **Runners**, gives the command that moves it to that image. See [Update a runner](update.md). To pin an image from the start, see [Any Linux VM](linux-vm.md#choose-the-runner-image).

On a Mac, [Add a runner on a Mac](add-a-runner-on-a-mac.md) makes the machine and pairs it with one command. On Linux, [Add a runner on Linux](add-a-runner-on-linux.md) does the same on the machine itself or in a VM.

## Steps

1. Open the account menu, then **Harnesses**, then the **Runners** tab, and choose **Add runner**. From a CLI harness form you can also pick **Add a runner…** in the **Runner** list.
2. Under **1. Set up a machine**, pick where the runner goes. The page shows the exact commands, values and links for that target, with the commit of your Dispand filled in. Copy them from the app: they are pinned to your Dispand's own version.
3. Set the machine up with that target's steps. The targets are listed below.
4. Under **2. Pair it**, copy the **Pair command** and run it on the machine. It shows a link and a short code.
5. Open the link in your browser, signed in to Dispand in the workspace the runner joins. Check that the page shows the same code and this machine, and name the runner (up to 100 characters, for example the machine's host name). Under **Who it serves**, choose **Only my own work** for a Private runner or **Everyone in** and the workspace's name for a Workspace one; without **Manage runners**, the page says `It will be Private: it runs only your own work.` and offers no choice. Then approve it. Only people with **Manage runners** can **Refuse** a request. A Read-only person sees `A Read-only person can't add a runner to <workspace>.` The code expires after 10 minutes. The machine then shows who approved it and for which workspace, and asks `Save this pairing? [y/N]`: answer `y` there. The sheet shows **Waiting for a new runner to come online…**. When the runner connects, the sheet closes. If you started from a harness form, you are back on that form with the new runner selected.
6. Run the **Model key command** on the machine. It asks for the provider key, then restarts the runner:

   ```sh
   sudo docker exec -it dispand-runner dispand-runner model-key anthropic && sudo docker restart dispand-runner
   ```

   The command shown is for Claude Code (`anthropic`). For Codex, use `openai` instead. See [Model keys and machine logins](credentials.md).

:::self-hosted
If your Dispand has no `https://` address yet (a new `npx dispand self-host` install, for example), the sheet shows **First, put Dispand on HTTPS** instead of these steps. Follow [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md), open Dispand at its new address, then choose **Add runner** again.
:::

**Back** leaves the sheet without creating anything.

## The eight targets

| Target | What you do | Page |
| --- | --- | --- |
| **Any Linux VM** | Give the shown lines as the VM's user data, or run the shown command on a Debian or Ubuntu machine | [Any Linux VM](linux-vm.md) |
| **Docker Compose** | Run three commands in a new folder on a home server or NAS | [Docker Compose](docker-compose.md) |
| **AWS** | Create a CloudFormation stack from `runner.yaml` | [AWS](aws.md) |
| **Azure** | **Deploy to Azure**, then fill in the template's form | [Azure](azure.md) |
| **Google Cloud** | Run the shown commands in Cloud Shell | [Google Cloud](google-cloud.md) |
| **Oracle Cloud** | **Deploy to Oracle Cloud** (Resource Manager stack) | [Oracle Cloud](oracle-cloud.md) |
| **DigitalOcean** | Create a Droplet with the shown user data | [DigitalOcean](digitalocean.md) |
| **Linode** | Create a Linode with the shown user data and a firewall | [Linode](linode.md) |

Every target ends the same way: a container named `dispand-runner` runs on the machine, and you pair it from an SSH or console session. The commands use `sudo docker …`. On the Docker Compose target, Dispand omits `sudo`, because that machine's user normally runs Docker directly. Drop `sudo` on any machine where your user is in the `docker` group.

## What the pair command does

The command looks like this, with your Dispand's address filled in:

```sh
sudo docker exec -it dispand-runner dispand-runner pair --server https://dispand.example.com --root /var/lib/dispand-runner/work
```

- `--server` is your Dispand's address. It must start with `https://`. Plain `http://` is accepted only for `localhost`, `127.0.0.0/8` or `::1`.
- `--root` is the folder where sessions run. In the container, use the path shown.
- The command shows a link and a short code. It collects its token with a secret it never shows, once you approve it.
- A runner shows who approved it and for which workspace before it saves the pairing. It prints the approver's name and email and the workspace, each on its own labeled line (`Approved by:`, `Email:`, `Workspace:`), and asks `Save this pairing? [y/N]`. Any answer but `y` or `yes` discards the approval: nothing is saved, and the runner doesn't appear in Dispand.
- Without a terminal to answer on (a script or a service), give the pair command `DISPAND_PAIR_APPROVER`, the email of the person who will approve it. The pairing is then saved only when that person approved it, and nothing is asked. With neither, it is saved only when the approver may manage the workspace's runners. The runner reads it in its container, so pass it to `docker exec`, or add it to the container's environment:

  ```sh
  sudo docker exec -e DISPAND_PAIR_APPROVER=pat@example.com dispand-runner dispand-runner pair --server https://dispand.example.com --root /var/lib/dispand-runner/work
  ```
- Every local check runs before it asks Dispand, so a mistake in the roots or server address does not use up a code.
- A container runner that is not paired yet waits. It connects as soon as `pair` finishes, with no restart.

When you approve it and confirm, the command prints `Paired as runner <id>.` and the path of the runner's configuration file.

:::tip
If a model key was set earlier and you pair the runner again, the key and the other local settings (such as `allowBypass`) are kept.
:::

## When pairing fails

| You see | What it means | What to do |
| --- | --- | --- |
| The code expired, or the page says the request was refused | The code was not approved within 10 minutes, or the approval was refused. | Run the pair command again for a new link and code. |
| `This pairing is not saved.`, or `the pairing was declined on this machine` | The approval was not confirmed on the machine, came from someone other than `DISPAND_PAIR_APPROVER`, or there was no terminal to confirm on. | Check who approved it, then run the pair command again from a terminal (`docker exec -it`). |
| `the server must use https (plain http only on localhost, 127.0.0.0/8 or ::1)` | The `--server` address is not HTTPS. | Use the `https://` address of your Dispand. |
| **Waiting for a new runner to come online…** never ends | The pair command was not run or not approved, its code expired, the address is wrong, or the machine is still pulling the image. | Check the machine: `sudo docker ps`, `sudo docker logs dispand-runner`. See [Troubleshooting runners](troubleshooting.md). |

The runner is created only when you approve it, so a pair command you never approved leaves nothing in the list.

## After pairing

- Create a CLI harness that uses the runner: see [Harnesses](../agents/harnesses.md).
- Check that the runner reports its CLIs. The container runner installs Claude Code at its first start, from the npm registry, and waits at most 20 seconds for it before it reports its CLIs. Until it is installed, Claude Code sessions fail and Codex sessions run. If Claude Code is missing, open the runner and choose **Refresh CLIs** later.
- To remove a runner from the machine: `sudo docker rm -f dispand-runner && sudo docker volume rm dispand-runner`, then delete the runner in Dispand.

:::hosted
The pair command names `https://app.dispand.com`. The machine must be able to reach it over HTTPS.
:::

:::self-hosted
The pair command names your own Dispand address (the value of `DISPAND_HOST`, served over HTTPS). Your reverse proxy must pass WebSockets on `/runner/ws`: see [HTTPS and reverse proxy](../self-hosting/reverse-proxy.md).
:::
