---
title: Add a runner
description: Set up a machine, get a pairing code in Dispand, pair the runner and give it a model key so your agents can run Claude Code or Codex on it.
sidebar:
  order: 2
---

Adding a runner has two parts: you set up a machine, then you pair it with your workspace. Only managers and the organization owner can add runners.

## Before you start

You need a Linux machine you control and can open an SSH or console session on. Each setup target below installs the same container image, `ghcr.io/polystartup/dispand-runner`, that Dispand built for its own version. A runner and its server must speak a compatible protocol, so always use the image **Add runner** names, not `latest`. See [Update a runner](update.md).

:::caution[Set up the machine first]
The pairing code is created only when you click **Add the runner**, and it expires 15 minutes later. Prepare the machine before you ask for a code.
:::

## Steps

1. Open the account menu, then **Harnesses**, then the **Runners** tab, and choose **Add runner**. From a CLI harness form you can also pick **Add a runner…** in the **Runner** list.
2. Under **1. Set up a machine**, pick where the runner goes. The page shows the exact commands, values and links for that target, with the runner image filled in. Copy them from the app: they are pinned to your Dispand's own version.
3. Set the machine up with that target's steps. The targets are listed below.
4. Under **2. Pair it**, type a **Runner name** (up to 100 characters, for example the machine's host name) and choose **Add the runner**.
5. Dispand shows a **Pairing code**, a **Pair command** and a **Model key command**. The code works once and expires in 15 minutes. Copy all three now: they go away as soon as the runner comes online, and the code is never shown again.
6. On the machine, run the pair command. It asks for the code. Type or paste it. Case and spaces around it do not matter. The page shows **Waiting for the runner to come online…**. When the runner connects, the sheet closes. If you started from a harness form, you are back on that form with the new runner selected.
7. Run the model key command on the machine. It asks for the provider key, then restarts the runner:

   ```sh
   sudo docker exec -it dispand-runner dispand-runner model-key anthropic && sudo docker restart dispand-runner
   ```

   The command shown is for Claude Code (`anthropic`). For Codex, use `openai` instead. See [Model keys and machine logins](credentials.md).

Before you choose **Add the runner**, **Back** leaves the sheet without creating anything.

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
- The code is never passed on the command line, where other users could read it. The command asks for it, or reads the `DISPAND_PAIRING_CODE` environment variable.
- Every local check runs before the code is spent, so a mistake in the roots or server address does not use up the code.
- A container runner that is not paired yet waits. It connects as soon as `pair` finishes, with no restart.

When pairing works, the command prints `Paired as runner <id>.` and the path of the runner's configuration file.

:::tip
If a model key was set earlier and you pair the runner again, the key and the other local settings (such as `allowBypass`) are kept.
:::

## When pairing fails

| You see | What it means | What to do |
| --- | --- | --- |
| `dispand-runner: the pairing code is unknown, used or expired: create a new one in Dispand` | The code was already used, mistyped or older than 15 minutes. Dispand answers the same way for all three. | Delete the runner on the **Runners** tab (see [Manage runners](manage.md#delete-a-runner)) and choose **Add runner** again for a new code. |
| `the server must use https (plain http only on localhost, 127.0.0.0/8 or ::1)` | The `--server` address is not HTTPS. | Use the `https://` address of your Dispand. |
| **Waiting for the runner to come online…** never ends | The pair command was not run, the code expired, the address is wrong, or the machine is still pulling the image. | Check the machine: `sudo docker ps`, `sudo docker logs dispand-runner`. See [Troubleshooting runners](troubleshooting.md). |

The runner is created when you choose **Add the runner**, and its code is shown only in that sheet. If you close the sheet without the code, or the code expires before you pair, the runner stays in the list and can't be paired. Delete it (see [Manage runners](manage.md)) and add the runner again.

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
