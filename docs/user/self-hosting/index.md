---
title: Self-hosting
description: What you run to host Dispand yourself, what it needs, and what you look after, from HTTPS to upgrades, backups and secrets.
editions: [self-hosted]
sidebar:
  order: 1
---

Self-hosted Dispand is the same app as app.dispand.com, run by you on your own machine. One install
is one organization with **one workspace**. You look after HTTPS, upgrades, backups and the secrets.
Dispand's team doesn't see your install.

## What you run

Two containers started by one Compose project, with their data in two named volumes:

| Part | What it is | Data |
| --- | --- | --- |
| `app` | The Dispand image, `ghcr.io/polystartup/dispand` (amd64 and arm64). It serves the web app and the API on plain HTTP, port 3000. | `dispand-files`, mounted on `/data`: attachments and the files of your tables |
| `postgres` | PostgreSQL 18 | `dispand-postgres`: the database |

Beside them you need:

- **A reverse proxy** that terminates HTTPS and forwards to port 3000. The app terminates no TLS.
  See [HTTPS and reverse proxy](reverse-proxy.md).
- **A name** for the install (`dispand.example.com`) that your browser and your runners can reach.
- **Runners**, when agents use Claude Code or Codex. A runner is a machine you control, separate
  from the server: see [Runners](../runners/index.md).

Optionally, a telemetry stack that receives the app's traces, metrics and logs:
see [Telemetry and health](telemetry.md).

Dispand publishes no minimum CPU, memory or disk size, and `compose.yaml` sets no limits on them.
Disk use grows with the database and with attachments, which the files quota caps at 10 GiB by
default (see [Files](../data/files.md)).

The reference Compose project runs the app hardened: a read-only file system, a tmpfs on `/tmp`,
no Linux capabilities, `no-new-privileges`, at most 256 processes, and the unprivileged user
`node`. The image is based on Node 26 and carries `git`, which Dispand uses to fetch the plugins and
marketplaces you add. It also holds the Apache-2.0 license, a NOTICE file and the third-party
notices, in `/usr/share/doc/dispand/`.

## What the server connects to

The app connects out to:

- `github.com`, for the two built-in plugin marketplaces (`anthropics/claude-plugins-official` and
  `anthropics/skills`), when a manager refreshes one or a plugin is installed or updated from it,
  and the Git addresses and skill sites of the marketplaces and plugins you add;
- `skills.sh`, the skill directory Stem searches, and visitors' AI hosts too if you set
  `DISPAND_VISITOR_SKILL_SEARCH=1`. Set `DISPAND_SKILLS_DIRECTORY=` (empty) in `.env` to turn every
  search off: see [Environment variables](configuration.md);
- the model providers of your cloud harnesses (`api.anthropic.com`, `api.openai.com`, or the base
  URL of an OpenAI-compatible server);
- the tools, MCP servers and OAuth servers you add;
- the push services of the browsers where people turn on notifications;
- your OTLP endpoint, when you set one.

Runners connect in, to the app. Docker pulls the images from `ghcr.io` (the app and the runner) and
Docker Hub (`postgres`).

## What is different from app.dispand.com

- Self-hosted Dispand **sends no e-mail**, and there is no mail setting.
- There is no public sign-up. The first visit creates the owner account, with a setup code you
  choose. See [Install with Docker Compose](install.md#create-the-owner-account).
- After that, people join by an invitation link, which you copy and hand over as on
  app.dispand.com. Only an invitation from the organization owner can create a new account. See
  [People and roles](../workspace/people.md).
- The install is limited to one workspace.
- You decide when to upgrade, and you keep the backups.

[Hosted or self-hosted](../get-started/hosted-or-self-hosted.md) compares the two.

## Where to go next

1. [Install with Docker Compose](install.md): the files, the `.env` and the first visit.
2. [HTTPS and reverse proxy](reverse-proxy.md): what the proxy in front of the app must do.
3. [Environment variables](configuration.md): every setting.
4. [Back up and restore](backup.md): set it up before you hold anything you can't lose.
5. [Upgrade](upgrade.md), [Rotate the secret key](secret-key.md), [Database](database.md),
   [Telemetry and health](telemetry.md) and [Troubleshooting](troubleshooting.md).

## Support and security

The security policy supports only what `main` publishes (the `latest` image). To report a
vulnerability, use GitHub's private vulnerability reporting on the
[repository](https://github.com/polystartup/dispand). Self-hosted Dispand doesn't defend against
someone with access to the host, the database or the environment of the app: they hold the keys.
See [Security model](../reference/security.md).
