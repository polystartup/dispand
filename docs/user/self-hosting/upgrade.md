---
title: Upgrade
description: Choose an image tag, verify it, upgrade a self-hosted Dispand safely, and update runners when the runner protocol changes.
editions: [self-hosted]
sidebar:
  order: 5
---

An upgrade is a new image of the app. The app migrates its database when it starts, so there is no
separate migration step. There is also no way to downgrade: the way back is a backup.

## Choose and verify an image

The images are at `ghcr.io/polystartup/dispand`, for amd64 and arm64.

| Tag | What it is |
| --- | --- |
| `latest` | The newest build of `main`. Every push to `main` publishes it. It is the default. |
| `sha-<7 characters>` | The build of one commit of `main`. It never moves. |
| `<version>` | The build of a release, tagged with its version without a `v` (for example `0.1.0`). A release doesn't move `latest`, and there are no floating tags such as `0` or `0.1`. |

Release notes are in the `CHANGELOG.md` of the [repository](https://github.com/polystartup/dispand):
see [Versions and releases](../reference/releases.md). Before an image is published, it starts on an
empty PostgreSQL and answers `/api/health`. A build of `main` must also migrate a database that holds
the schema and sample data of the `latest` image before it.

Set the tag with `DISPAND_IMAGE_TAG` in `.env`. Compose reads it as part of the image name, so
`DISPAND_IMAGE_TAG=sha-1a2b3c4` runs that commit.

### Verify an image

Every published image, the app's and the runner's, carries an SBOM and signed build provenance. To
run only an image that this repository's workflows built from `main`, check its digest with the
GitHub CLI:

```sh
digest="$(docker buildx imagetools inspect ghcr.io/polystartup/dispand:latest --format '{{json .Manifest.Digest}}' | tr -d '"')"
gh attestation verify "oci://ghcr.io/polystartup/dispand@${digest}" -R polystartup/dispand --source-ref refs/heads/main
```

When it passes, put the digest in `.env` so Compose runs exactly that image. `<digest>` is the
value the first command printed, `sha256:` included:

```sh
DISPAND_IMAGE_TAG=latest@<digest>
```

Set it in `.env`, not in the shell: a variable of the shell wins over `.env`. Verify again before
each update.

:::caution[No auto-updater on latest]
Don't let an auto-updater, such as Watchtower, pull `latest`. `latest` moves on every push to
`main`, and each new image migrates the database when it starts, with no backup and no way back.
A runner protocol change can also leave your runners refused until you update them. Pin
`DISPAND_IMAGE_TAG=sha-<commit>` and upgrade with the steps below, backup first.
:::

## Upgrade

Dispand is still a prototype, so a migration may rewrite or delete rows. The workspace migrations assign rows by their owner, run, runner or agent, and rows without a valid placement may be deleted. Where two catalog entries would collide they keep one, and colliding table names are renamed. After upgrading, check your workspace settings, tools and the files limit (it starts again at 10 GiB), and connect again the tools you connected by OAuth: they are signed out, and the account then serves the whole workspace. Runners that can't be placed are covered under [Existing runner placement](#existing-runner-placement).

1. [Back up](backup.md). The new image migrates the database when it starts, and a migration may
   rewrite or delete rows, so once the migrations have run, a backup is the only way back.
2. Note the digest of the image that runs now, in case you go back. A `sha-` tag names a build of `main`, and a release is tagged with its version only, so the digest is what always pulls the same image again:

   ```sh
   docker image inspect -f '{{index .RepoDigests 0}}' "$(docker inspect -f '{{.Image}}' "$(docker compose ps -q app)")" | cut -d@ -f2
   ```

3. If you pin the image, change `DISPAND_IMAGE_TAG` in `.env` now.
4. Update the reference Compose project, which can change between versions. Your changes are in
   `compose.override.yaml` and `.env` (see
   [Your changes to the Compose project](configuration.md#your-changes-to-the-compose-project)), so
   `git pull` in your clone updates `compose.yaml` cleanly. Read what will change in it, then pull:

   ```sh
   git fetch
   git diff HEAD '@{u}' -- compose.yaml
   git pull
   ```

   A new required variable stops Compose with its name until you add it to `.env`.
5. Pull and restart, from the folder of `compose.yaml`:

   ```sh
   docker compose pull
   docker compose up -d
   ```

   If you run the [example telemetry stack](telemetry.md#example-stack) and started it with `-f`,
   first add its `COMPOSE_FILE` line to `.env`: without it, these commands leave the stack out and
   the app stops sending telemetry.

6. Watch the start with `docker compose logs -f app`, and check `docker compose ps` shows `app` as
   healthy. The app migrates the database before it takes any work. If its start fails, it logs
   `app.start failed`, tries again every 5 seconds and stays unhealthy. The app's log names only the
   kind of error: the database's log (`docker compose logs postgres`) holds the message and the
   statement that failed. Every pending migration runs in one transaction, so when the failed
   statement is a migration's, the database is as the image you ran before left it: set
   `DISPAND_IMAGE_TAG` back to that image and run `docker compose up -d`. Otherwise, go back with
   the backup (below).
7. Update your runners if the runner protocol changed (below).

People who have Dispand open in a browser don't need to do anything. Their tab reloads itself at
the next safe moment. When the person has typed text in a field, the tab shows "A new version is
available." with a **Reload** button instead, so nothing typed is lost.

## Go back

An older image doesn't know a newer schema. To go back after an upgrade that succeeded, restore the
backup you took before it, with the image it was taken with:

1. Set `DISPAND_IMAGE_TAG=latest@<the digest you noted>` in `.env` (`sha256:` included; the digest decides, whatever the tag).
2. Restore the backup: see [Back up and restore](backup.md#restore).

## Runner protocol changes

An upgrade of the app may stop accepting your runners' protocol version. Upgrade the app first, then
each runner that shows **Needs an update**: the account menu, then **Harnesses**, then the
**Runners** tab, gives the commands for it, and the runner keeps its pairing. See
[Update a runner](../runners/update.md).

## Existing runner placement

The workspace migration keeps runners' credentials. An install with one workspace upgrades by
itself. If a runner's agents and job history point at different workspaces, or several workspaces
could own a runner nothing uses, the migration rolls back and reports the runner IDs. The image
you ran before still works on the database. For the reference deployment, `docker compose logs postgres`
shows the error and the IDs. Open the database shell with
`docker compose exec postgres psql -U dispand -d dispand`.

Look up the runner and workspace names, then record where each reported runner belongs:

```sql
SELECT id, name, owner_id FROM runners;
SELECT w.id, w.name, o.name AS organization FROM workspaces w JOIN organizations o ON o.id = w.organization_id;
CREATE TABLE IF NOT EXISTS public.dispand_runner_workspace_assignments (
  runner_id text PRIMARY KEY REFERENCES public.runners(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE
);
INSERT INTO public.dispand_runner_workspace_assignments (runner_id, workspace_id)
VALUES ('<reported runner ID>', '<chosen workspace ID>')
ON CONFLICT (runner_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id;
```

Start the upgrade again after recording each choice. A runner with active sessions can be assigned
only to their workspace: if it serves several workspaces, finish those sessions on the image you ran
before first. To change a choice before the migration succeeds, update the mapping. With PGlite, run
the same SQL with the data directory opened by you alone, the app stopped.

## If PostgreSQL changes major version

A volume snapshot restores only under the same PostgreSQL major version, and a dump restores under
a later one. See [Back up and restore](backup.md).
