---
title: Back up and restore
description: Back up a self-hosted Dispand's database and files, keep the keys apart, restore onto empty volumes, and rehearse a restore.
editions: [self-hosted]
sidebar:
  order: 6
---

An install's state is its database and its attachments: the two volumes `dispand-postgres` and
`dispand-files`. Docker names them after the Compose project, `dispand_dispand-postgres` and
`dispand_dispand-files`: those are the names `docker volume ls` shows and a volume backup tool
needs. Back up both before every [upgrade](upgrade.md), and on a schedule of your own.
Self-hosted Dispand makes no backups itself.

## What to keep

- **The database and the files**, together. They must come from the same moment.
- **The `.env` file**, and above all `DISPAND_SECRET_KEY` and `DISPAND_AUTH_SECRET`, apart from the
  backups, in a password manager for example. API keys and tool headers in a dump are sealed with
  `DISPAND_SECRET_KEY`: a dump without it opens no stored secret, and whoever holds both opens them
  all. Without `DISPAND_AUTH_SECRET`, every session ends, and
  whoever turned two-factor sign-in on is locked out until a [reset with the setup code](../workspace/account.md#what-an-account-cant-do).

:::note[Not in the backup]
A runner's own CLI transcripts stay on the runner's machine. A backup of the server doesn't hold
them.
:::

## Back up one workspace as a file

The organization's owner can also download an encrypted copy of one workspace from **Settings › People**, while Dispand
runs. The file holds the whole workspace: its data and files, its agents, its history, its secrets such as tools' keys,
the hashes of people's passwords (never the passwords themselves), and each person's private conversations, pages and
memory. Everyone in the workspace is told. See [Export a workspace](../workspace/export.md).

It is encrypted with a passphrase that the owner chooses. Nobody can open the file without it, so keep the passphrase in
a password manager, apart from the file. The file needs neither `DISPAND_SECRET_KEY` nor `DISPAND_AUTH_SECRET`.

It doesn't replace the backup below, which holds the whole install and is what you restore after a failure.

## Back up

Run these from the folder of `compose.yaml`. The app stops for the time it takes, so the database
and the files match:

```sh
(
  umask 077
  trap 'trap "" INT TERM HUP; docker compose start app' EXIT
  trap 'trap "" INT TERM HUP; exit 1' INT TERM HUP
  docker compose stop app
  docker compose exec -T postgres pg_dump -U dispand -d dispand -Fc > dispand.dump
  docker compose run --rm --no-deps -T --entrypoint tar app -czf - -C /data . > dispand-files.tar.gz
)
```

:::caution[Copy the files out]
Each run replaces the two files of the run before, even when a command fails, and keeps the
permissions of files that already exist: `chmod 600` any that an earlier run left. Once every
command has succeeded, copy `dispand.dump` and `dispand-files.tar.gz` somewhere else, together.
:::

While the app is stopped, nobody can use Dispand, nothing new starts and runners are disconnected.
Jobs that were running go on once the app is back. A tool call that an agent on a cloud harness had
under way is not made again: the agent is told it was cut. A schedule that came due during the stop
fires once afterwards (see [Triggers](../automate/triggers.md#schedule)).

### Back up every night

Run the backup from a script, so that a failed step neither leaves the app stopped nor replaces
the last good backup. Save this as `/usr/local/bin/dispand-backup`, with your own folder of
`compose.yaml`, and make it executable (`chmod 700`):

```sh
#!/bin/sh
set -eu
umask 077 # the dump and the archive are for this account only
cd /opt/dispand/deploy # the folder of compose.yaml and .env
day=$(date +%F)
trap 'trap "" INT TERM HUP; docker compose start app' EXIT # a second signal doesn't skip the restart
trap 'trap "" INT TERM HUP; exit 1' INT TERM HUP # sh skips the line above when a signal kills it
docker compose stop app
docker compose exec -T postgres pg_dump -U dispand -d dispand -Fc > "dispand-$day.dump.part"
docker compose run --rm --no-deps -T --entrypoint tar app -czf - -C /data . > "dispand-files-$day.tar.gz.part"
mv "dispand-$day.dump.part" "dispand-$day.dump"
mv "dispand-files-$day.tar.gz.part" "dispand-files-$day.tar.gz"
# Copy both files off this host here, with the tool you use.
```

The script stops at the first failure, or when it is interrupted (Ctrl-C, a lost SSH session), and
starts the app again either way. Files of a failed run keep their `.part` ending, so the backups of
earlier days stay whole. Delete old ones as your retention needs.

Run it every night at 03:00 from the crontab of a user who can run `docker`
(`crontab -e`):

```sh
0 3 * * * /usr/local/bin/dispand-backup >> "$HOME/dispand-backup.log" 2>&1
```

## Restore

Restore onto empty volumes: on a new host, with the same `DISPAND_SECRET_KEY` and
`DISPAND_AUTH_SECRET` in its `.env`, or on this host once `docker compose down -v` has deleted the
install's volumes for good. The dump holds no database password, so `DISPAND_POSTGRES_PASSWORD` may
be a new one.

```sh
docker compose up -d --wait postgres &&
  docker compose exec -T postgres pg_restore -U dispand -d dispand --single-transaction < dispand.dump &&
  docker compose run --rm --no-deps -T --entrypoint tar app -xzf - -C /data < dispand-files.tar.gz &&
  docker compose up -d
```

The app starts only once both restores have succeeded.

:::danger[down -v deletes the data]
`docker compose down -v` deletes the volumes of the install for good. Run it only when you hold a
backup you have checked.
:::

### Which image to restore with

Restore with the image the backup was taken with, or a later one: an older image doesn't know a
newer schema. To go back after an upgrade, set
`DISPAND_IMAGE_TAG=latest@<digest>` in `.env` before the restore. The
digest is the one you noted before you pulled: see [Upgrade](upgrade.md#upgrade).

### Restore after a key rotation

A dump taken before a [rotation of the secret key](secret-key.md) restores the same way, with the
key it was taken under set as `DISPAND_SECRET_KEY_PREVIOUS`.

## Snapshot of the volumes

A snapshot of the volumes, taken with the stack stopped, works too. It restores only under the
PostgreSQL major version that `compose.yaml` pins (a dump restores under a later one too).

```sh
docker compose stop
docker compose run --rm --no-deps -T --entrypoint tar postgres -czf - -C /var/lib/postgresql . > dispand-postgres.tar.gz
docker compose run --rm --no-deps -T --entrypoint tar app -czf - -C /data . > dispand-files.tar.gz
docker compose start
```

Put it back onto empty volumes before anything starts. PostgreSQL started first would make a new
database under the files. Use the `DISPAND_POSTGRES_PASSWORD` the snapshot was taken with: a
snapshot holds the database's password, so a new one is refused.

```sh
docker compose run --rm --no-deps -T --entrypoint tar postgres -xzf - -C /var/lib/postgresql < dispand-postgres.tar.gz &&
  docker compose run --rm --no-deps -T --entrypoint tar app -xzf - -C /data < dispand-files.tar.gz &&
  docker compose up -d
```

## With PGlite

With PGlite (`DATABASE_URL=pglite:///<directory>`), the database is that directory. Stop the app,
because PGlite holds its files open and a copy taken while it runs may be torn. Copy the directory
and `DISPAND_FILES_DIR`, then start the app again. To restore, put both copies back while the app is
stopped. See [Database](database.md).

## Rehearse a restore

Restore once into a copy, so you know the backups work. A Compose project of another name has
volumes of its own, so this leaves your install untouched:

```sh
docker compose -p dispand-check up -d --wait postgres
docker compose -p dispand-check exec -T postgres pg_restore -U dispand -d dispand --single-transaction < dispand.dump
docker compose -p dispand-check exec postgres psql -U dispand -d dispand -c 'select (select count(*) from "user") as people, (select count(*) from runs) as jobs'
docker compose -p dispand-check down
docker volume rm dispand-check_dispand-postgres
```

The query counts people and Jobs: compare them with what the install shows.
