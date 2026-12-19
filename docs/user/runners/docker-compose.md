---
title: Docker Compose
description: Run a Dispand runner with Docker Compose on a Linux home server or NAS, with gVisor, then pair it and set its model key.
sidebar:
  order: 4
---

Use this target for a Linux home server or a NAS that runs Docker Compose. The runner is the supervisor container alone. It publishes no port, because it connects out to Dispand. Its state (pairing, CLI logins, model keys) is the `dispand-runner` volume.

Choose **Add runner** as [Add a runner](add.md) describes, and under **1. Set up a machine**, pick **Docker Compose**.

:::caution[Keep other workloads off this host]
The supervisor gets the Docker socket, which is root on this host, and its group, to start one worker per conversation. Nothing else gets it. Workers never reach the host's own addresses: the supervisor reads them at each check.
:::

:::caution[Your local network stays reachable]
Every private address other than the host's own stays reachable from a Claude Code or Codex session, as it would from the host itself: the NAS, the router's admin page, cameras. See [Network](sandbox.md#network). To keep your local network out of reach, put the runner on a VLAN or VM of its own.
:::

## Install gVisor

Install gVisor (`runsc`) and register it with Docker before you start the runner. Without gVisor, the runner runs only Claude Code sessions and restricted Jobs: it refuses ordinary Codex sessions, and personal [subscriptions](subscriptions.md) are not available. See [gVisor and runc](index.md#gvisor-and-runc). Don't run `cloud-init.sh` on this host for it: the script also starts a `dispand-runner` container of its own, which clashes with this one.

On a Debian or Ubuntu host, these are the steps `cloud-init.sh` takes, from gVisor's own repository:

```sh
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://gvisor.dev/archive.key -o /etc/apt/keyrings/gvisor.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/gvisor.asc] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install
sudo systemctl reload docker
```

`docker info --format '{{json .Runtimes}}'` then lists `runsc`. These steps need `apt`. On a NAS where gVisor can't be installed, only Claude Code sessions run.

The runner looks for gVisor once, at each start. After `docker compose up -d` (or a restart, if the runner already ran), `docker logs dispand-runner` prints `dispand-runner: sandbox self-test passed on runsc`. It reads `on runc` when the runner fell back to Docker's default runtime.

## Run it

In a new folder on the host, run the commands the sheet shows under **Commands to run in a new folder**. They download `compose.yaml`, write `.env` and start the runner:

```sh
curl -fsSLO https://raw.githubusercontent.com/polystartup/dispand/<commit>/deploy/runner/compose/compose.yaml
printf 'DOCKER_GID=%s\nDISPAND_RUNNER_IMAGE=%s\n' "$(stat -c %g /var/run/docker.sock)" "<image>" > .env
docker compose up -d
```

- `DOCKER_GID` is the group that owns the Docker socket. It is required: Compose stops with `set DOCKER_GID to the group id of /var/run/docker.sock` without it.
- `DISPAND_RUNNER_IMAGE` is the image the sheet names, built from your Dispand's own commit. A runner must speak a protocol your Dispand accepts, and without this value Compose runs `ghcr.io/polystartup/dispand-runner:latest`, which follows `main`.
- The container is named `dispand-runner`, so the same `docker exec -it dispand-runner ...` commands work on every target. It restarts always.

On this target the sheet shows its commands without `sudo`, for a user in the host's `docker` group. Add `sudo` if yours is not.

### Rootless Docker and Docker Desktop

With rootless Docker or Docker Desktop, Docker's network is not the machine's. Add the machine's addresses to `.env`, separated by commas, then run `docker compose up -d` to recreate the runner with them. Without them, the runner refuses every session with `this Docker's network isn't the machine's: DISPAND_HOST_ADDRESSES must list the machine's addresses`.

```sh
echo 'DISPAND_HOST_ADDRESSES=<addresses>' >> .env
docker compose up -d
```

`compose.yaml` mounts the Docker socket at `/var/run/docker.sock` and takes `DOCKER_GID` from that path. A daemon whose socket is elsewhere needs its own mount and group, which this guide doesn't cover.

That list does not follow the machine. Give it addresses that do not change. When they do, update `.env` and run `docker compose up -d`: a restart keeps the old list.

## Pair it

Pair the runner on the host as [Add a runner](add.md#steps) describes: under **2. Pair it** on the sheet, name the runner and choose **Add the runner**, then run the **Pair command** and the **Model key command** it shows (the model key command sets `anthropic`, for Claude Code: for Codex, replace `anthropic` with `openai`, and run it for both when harnesses use both CLIs). The pairing code works once and expires 15 minutes after you choose **Add the runner**. In the Compose folder, `docker compose restart runner` restarts the runner too.

## Update it

When the runner needs an update before it can connect, open the account menu, then **Harnesses**, then the **Runners** tab: a banner there gives the command to run in the folder of `compose.yaml`. It records the image built for your Dispand in `.env` and recreates the container. The volume keeps the pairing and the model keys. See [Update a runner](update.md).

## Remove it

```sh
docker compose down --volumes
```

Then delete the runner in Dispand (see [Manage runners](manage.md)).
