---
title: Install with Docker Compose
description: Start Dispand and PostgreSQL with the reference Compose project, then create the owner account on your first visit.
editions: [self-hosted]
sidebar:
  order: 2
---

This page installs Dispand on one host that runs Docker Compose. You finish with an owner account
and an empty workspace.

## One command, on this machine

To try Dispand on your own computer (macOS, Linux, or Windows with Docker Desktop), run:

```sh
npx dispand self-host
```

You need Node.js 26 or later and Docker with Compose 2.24.4 or later, running. Before it changes
anything, the command checks Node.js, Docker and Compose, that the images can be downloaded, the
folder, the port and the free disk space (2 GiB), and lists the results. Every problem it can see shows at
once, each with what to do; then it stops, and you run it again once they are fixed. Some checks
need Docker: while Docker or Compose is missing, they wait for the next run. It doesn't install Docker, and it uses only a Docker on this machine: if
`docker context` or `DOCKER_HOST` points to another machine, it stops and says how to switch back. Then it:

1. writes the Compose project in `~/.dispand/server`: the reference `compose.yaml` of its release, a
   `compose.override.yaml` that publishes the app on this machine only, and a `.env` with secrets
   made on your machine, readable only by your account;
2. starts the project and waits up to 5 minutes for the app's health check. If a service doesn't
   become healthy, it names it and gives the `docker compose logs` command to read;
3. opens `http://127.0.0.1:3000/setup` in your browser, where you
   [create the owner account](#create-the-owner-account).

The setup screen asks for the setup code. The command doesn't print it: open
`~/.dispand/server/.env` in an editor and copy the value of `DISPAND_SETUP_CODE`.

Options:

| Option | Default | What it sets |
| --- | --- | --- |
| `--dir <folder>` | `~/.dispand/server` | Where the files go. |
| `--port <port>` | `3000` | The port on `127.0.0.1`. A port in use stops the command: choose another. |
| `--project <name>` | `dispand` | The Compose project's name, which prefixes its containers and volumes. |
| `--domain <name>` | none | The name to serve Dispand at over HTTPS, such as `dispand.example.com`: see [With a domain name](#with-a-domain-name). Not with `--port`. |

Run without a terminal (in a script), it asks nothing and takes the defaults.

Run it again whenever you like: it never replaces an install. When its folder holds an install, it
keeps its secrets, port and data, starts it if it is stopped (it asks first in a terminal) and opens
it. A run cut short resumes with the same secrets. If containers or volumes of a Compose project of
that name exist but the folder has no `.env` for them, it stops and changes nothing: put that
install's `.env` back in the folder, or choose another `--project` and `--port`. It never deletes a
volume.

From the folder, the usual Compose commands manage it: `docker compose stop` and
`docker compose start`; [Back up and restore](backup.md) as for any install;
`docker compose down` removes the containers and keeps the data, and `docker compose down --volumes`
deletes the data for good. Keep a copy of `.env` apart from your backups.

To upgrade, run `docker compose pull` and `docker compose up -d` in the folder: the app's image is
`latest` unless you pin it ([Upgrade](upgrade.md#choose-and-verify-an-image)). The folder is not a
clone, so `compose.yaml` stays as the command wrote it: when a release changes it, copy the new
`deploy/compose.yaml` over it, then run `docker compose up -d`. Leave `.env` and
`compose.override.yaml` as they are.

The app is then reachable from this machine only, on plain HTTP: the command publishes it on
`127.0.0.1`. On Linux, run Docker Engine 28.3.3 or later, as step 3 below explains, or neighbor hosts
may reach it; the command warns about an older Engine. To reach it from other machines, give it a
name: run the command again with `--domain` ([With a domain name](#with-a-domain-name)). Or put
[HTTPS and a reverse proxy](reverse-proxy.md) of your own in front of it, then, in the folder:

1. In `.env`, set `DISPAND_HOST` to the name you serve Dispand at, without `https://`.
2. In `compose.override.yaml`, remove the `environment:` and `BETTER_AUTH_URL` lines, and set the
   port as [Close port 3000 to everyone but the proxy](reverse-proxy.md#close-port-3000-to-everyone-but-the-proxy)
   shows for where your proxy runs.
3. Run `docker compose up -d`, and sign in at the `https://` address.

Runners in a VM or on another machine need that HTTPS address too: add one with
`npx dispand runner` ([Add a runner on a Mac](../runners/add-a-runner-on-a-mac.md)).

### With a domain name

Webhooks, connected AI apps, phone notifications, tool sign-ins and runners need Dispand at a public
`https://` address. On a server that the internet reaches on ports 80 and 443, with a DNS name that
points to it, run:

```sh
npx dispand self-host --domain dispand.example.com
```

Replace `dispand.example.com` with your name, without `https://`. Then the command:

1. checks, with the rest of its list, that the name resolves to an address of this machine, and that
   ports 80 and 443 are free. A name that doesn't resolve, or a port another program holds, stops it
   before anything starts. A name that resolves to another address is a warning only: behind a
   router or a cloud's NAT, the public address isn't on the machine. Go on if that address forwards
   ports 80 and 443 here;
2. writes `deploy/compose.https.yaml` of its release as `compose.override.yaml`: it adds
   [Caddy](https://caddyserver.com) to the project, the only service published (on ports 80 and 443),
   and publishes no port of the app. Caddy does what [the proxy must do](reverse-proxy.md#what-the-proxy-must-do).
   It also turns IPv6 on for the project's network, so that each IPv6 visitor keeps their own address
   for the sign-in limit. It needs Docker Engine 28.3.3 or later, and stops before it changes anything
   on an older one, where other hosts could reach the app without going through Caddy;
3. sets `DISPAND_HOST` to the name in `.env`, starts the project, and waits up to 2 minutes for
   `https://dispand.example.com` to answer with a valid certificate, which Caddy gets from Let's
   Encrypt on its own;
4. opens `https://dispand.example.com/setup`, or prints it when the machine has no browser.

Caddy renews the certificate before it expires, as long as the name points here and port 80 or 443
stays reachable. Its certificates and its ACME account stay in the volume `caddy-data`.

If the certificate doesn't arrive in time, the command says so and keeps everything: read
`docker compose logs caddy` in the folder, fix what it names (most often the DNS record or a
firewall on 80 and 443), and run the command again. See
[The certificate doesn't arrive](troubleshooting.md#the-certificate-doesnt-arrive).

An install made without `--domain` gains one the same way, with its data and secrets: run the
command again with `--domain`. It replaces `compose.override.yaml` only when the file is as the
command wrote it; with changes of yours in it, it stops and changes nothing. Once an install has a
domain, running the command again, with or without `--domain`, keeps it. To move to another name,
run it with the new one. If `.env` names a domain but `compose.override.yaml` is missing, the command
stops rather than guess how the install is reached: run it with `--domain` to serve it with Caddy, or
put your own override back.

To upgrade, `docker compose pull` and `docker compose up -d` update Caddy with the app. The command
never rewrites your `compose.override.yaml`: when a release changes `deploy/compose.https.yaml`, copy
it over yours, then run `docker compose up -d --force-recreate`.

## Install by hand

To install by hand, on a server, you need Docker with the Compose plugin (2.24.4 or later), `openssl` to make secrets, and a reverse proxy for HTTPS
(you set it up in step 5).

1. Get the reference Compose project. It is the `deploy` folder of the repository:

   ```sh
   git clone https://github.com/polystartup/dispand.git
   cd dispand/deploy
   ```

2. Write a `.env` file next to `compose.yaml`. Replace `dispand.example.com` with the name you
   serve Dispand at, without `https://`:

   ```sh
   (
   umask 077
   [ -e .env ] || cat > .env <<EOF
   DISPAND_HOST=dispand.example.com
   DISPAND_AUTH_SECRET=$(openssl rand -base64 32)
   DISPAND_SECRET_KEY=$(openssl rand -base64 32)
   DISPAND_SETUP_CODE=$(openssl rand -base64 24)
   DISPAND_POSTGRES_PASSWORD=$(openssl rand -hex 24)
   EOF
   )
   chmod 600 .env
   ```

   Compose refuses to start when one of these five is missing, and names it. The database password
   uses letters and digits only (`-hex`) because it becomes part of the database address.

   The command writes `.env` only when there is none. Never replace the `.env` of an install that
   has started once: PostgreSQL keeps the password it got at its first start, so the app then
   repeats `app.start failed`, and a new `DISPAND_SECRET_KEY` leaves every stored secret
   unopenable. If you lost the file, restore your copy of it.

   :::danger[Keep .env safe]
   `.env` holds the keys to everything the install stores. Keep it out of version control and
   readable only by the account that runs Compose. Keep a copy apart from your backups, in a
   password manager for example: without `DISPAND_SECRET_KEY` the secrets in a backup can't be
   opened. See [Back up and restore](backup.md).
   :::

3. Publish port 3000 on the host's loopback only, for a reverse proxy on the same host. Write a
   `compose.override.yaml` next to `compose.yaml`, which Compose reads on top of it:

   ```sh
   [ -e compose.override.yaml ] || cat > compose.override.yaml <<'EOF'
   services:
     app:
       ports: !override
         - "127.0.0.1:3000:3000"
   EOF
   ```

   `compose.yaml` alone publishes port 3000 on every interface of the host, where a client could
   reach the app without the proxy. Before Docker Engine 28, neighbor hosts on the host's network could also reach a port published on the loopback, and on a host with firewalld, so could they after a firewalld reload before Engine 28.3.3: run Engine 28.3.3 or later. `!override` needs Docker Compose 2.24.4 or later
   (`docker compose version`). `docker compose config` then shows one entry under the `ports`
   of `app`, with `host_ip: 127.0.0.1`. The command writes the file only when there is none. If port 3000 is taken on the host, change only the left side, for
   example `127.0.0.1:8080:3000`, and point the proxy at that port. For a proxy in a container or on
   another host, write the file as
   [Close port 3000 to everyone but the proxy](reverse-proxy.md#close-port-3000-to-everyone-but-the-proxy)
   shows instead. Keep all your changes to the Compose project in this file: see
   [Your changes to the Compose project](configuration.md#your-changes-to-the-compose-project).

4. Pull the images and start the project, from the same folder:

   ```sh
   docker compose pull
   docker compose up -d
   ```

   PostgreSQL starts first, and the app waits for its health check. As it starts, the app migrates
   the database, which creates its tables on a new install. If the database isn't ready yet, the
   app logs `app.start failed` and tries again every 5 seconds.

5. Put a reverse proxy in front of port 3000. See [HTTPS and reverse proxy](reverse-proxy.md).

6. Check that the app is up. `docker compose ps` shows `healthy` for `app` once
   `/api/health` answers (see [Telemetry and health](telemetry.md#health-check)).

:::note[Pin the image]
`DISPAND_IMAGE_TAG` is `latest` unless you set it. To run an exact image, or to verify it before
you run it, see [Upgrade](upgrade.md#choose-and-verify-an-image).
:::

:::caution[A first try without HTTPS]
Dispand needs HTTPS. For a first try on a network you trust, you can run it on plain HTTP, but your
password and API keys then cross the network unencrypted. See
[Plain HTTP for a first try](reverse-proxy.md#plain-http-for-a-first-try).
:::

## Create the owner account

Open `https://dispand.example.com`. A fresh install sends you to the setup screen,
**Welcome to Dispand**, with the subtitle "Create the owner account to get started."

| Field | What to enter |
| --- | --- |
| **Name** | Your name. Required. |
| **Email** | Your address, used to sign in. Required. |
| **Password** | 8 to 128 characters. Required. |
| **Setup code** | The `DISPAND_SETUP_CODE` of your `.env` (the screen reminds you: "Find it in the server's settings as DISPAND_SETUP_CODE."). Required. |
| **Organization (optional)** | The organization's name, up to 120 characters. Left empty: `My organization`. |
| **Workspace (optional)** | The first workspace's name, up to 120 characters. Left empty: `Main workspace`. |

To change the default names, expand **Organization and workspace** and fill in either or both names.

Select **Create account**. You are signed in and land on a new conversation. You are the
organization owner. Setup also creates the organization, its workspace and its built-in plugin
marketplaces.

What to know about this screen:

- It works once, while no account exists. After that, `/setup` sends you to the sign-in page, and
  new people join by invitation. See [People and roles](../workspace/people.md).
- Any refusal (a wrong code, an account that already exists) shows "Could not create the account.
  Check the details and try again." Check the code against your `.env`.
- Wrong codes are counted. After 5 wrong codes from one client address, every attempt from that
  address is refused with "Too many attempts. Wait a moment and try again.", even with the right
  code. After 20 wrong codes in all, every attempt from any address is refused the same way. Both
  last until 15 minutes have passed since the first wrong code. The counts live in the app's
  memory, so a restart clears them. The client address comes from the `X-Real-IP` header your
  proxy sets.
- `DISPAND_SETUP_CODE` stays required at every start, even after setup: with it, **Forgot
  password?** on the sign-in page sets a new password for any account, the owner's included (see
  [Your account](../workspace/account.md#what-an-account-cant-do)). Keep it as secret as the
  owner's password; if it may have leaked, change it in `.env` and run `docker compose up -d`,
  which recreates the app with it (a restart keeps the old one).

## Next steps

- Add a harness and your first agent: [First steps](../get-started/first-steps.md).
- Set up [backups](backup.md) before you rely on the install.
- Add a [runner](../runners/index.md) if agents use Claude Code or Codex.

## Stop and start

`docker compose stop` stops the project and `docker compose start` starts it again. On a stop the
app has 20 seconds: it closes the runners' connections, lets requests finish for up to 5 seconds,
cuts the streams still open and closes the database. `restart: unless-stopped` brings both
containers back after a reboot of the host, unless you stopped them: they then stay stopped.
