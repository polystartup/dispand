---
title: Database
description: The PostgreSQL 18 database of a self-hosted Dispand, one app per database, pooling, PGlite, and what to do when the app can't take its lock.
editions: [self-hosted]
sidebar:
  order: 8
---

Dispand stores everything except attachments in one database. The reference Compose project runs
it in a `postgres` container.

## PostgreSQL in the reference project

- The image is PostgreSQL 18 (`postgres:18`, pinned by digest in `compose.yaml`). Its data is in
  the `dispand-postgres` volume, mounted on `/var/lib/postgresql`.
- The user, the password and the database are `dispand`, `DISPAND_POSTGRES_PASSWORD` and `dispand`.
- The database has no published port: only the app reaches it, over the project's network.
- It is created with the builtin `C.UTF-8` locale (`--locale-provider=builtin`), so text sorts in
  code-point order. PostgreSQL reads these options only when its data directory is empty, on the
  first start. A database that you create some other way may sort text differently.
- A dump restores under a later PostgreSQL major version, a volume snapshot only under the same
  one. See [Back up and restore](backup.md).

## Use a PostgreSQL of your own

In `compose.override.yaml` (see
[Your changes to the Compose project](configuration.md#your-changes-to-the-compose-project)), set
`DATABASE_URL` of `app`, drop its `depends_on`, and keep the `postgres` service from starting:

```yaml
services:
  app:
    environment:
      DATABASE_URL: postgres://user:password@db.example.com:5432/dispand
    depends_on: !reset {}
  postgres:
    profiles: [unused]
```

`compose.yaml` still names `DISPAND_POSTGRES_PASSWORD`, so keep a value for it in `.env`, unused.
The database must exist, and its user
must be allowed to create schemas, tables, functions and triggers in it. Dispand is tested on
PostgreSQL 18, the version the reference project runs.

Connect the app to PostgreSQL directly, or through a pooler in session mode, **never in transaction
mode**. The app's lock on its database, and the statements it runs most (named prepared
statements, which PostgreSQL keeps per connection), need the app's connections to be its own.

## One app per database

The app holds its database while it runs, with a PostgreSQL advisory lock, so its engine is the
database's only one. Two apps must never run on one database.

- A second app started on the same database exits at once with code 1 and logs `another Dispand
  process runs on this database: this one stops`.
- If PostgreSQL restarts, ends the app's connection, or stops answering on it for about 20 seconds
  (a lost host, a failover), the app logs `database lock lost` and exits the same way. A supervisor
  starts it again: in the reference project, `restart: unless-stopped`. The app doesn't take the
  lock again itself, because another app may hold it by then.
- An app whose host died keeps the lock until PostgreSQL gives up on its connection, within about 15
  seconds.

### The app refuses to start while no other runs

If an app still refuses to start while no other one runs (a proxy in between can keep the old
connection open), end that connection. Connect to the app's database (for the reference project,
`docker compose exec postgres psql -U dispand -d dispand`) and run:

```sql
SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = 6580595
  AND objid = 1885433444 AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database());
```

## PGlite, an embedded database

Instead of PostgreSQL, the app can keep its database in a directory with PGlite, an embedded
PostgreSQL:

- `DATABASE_URL=pglite:///<directory>` stores it in that directory. The image's `/data` volume is a
  place for it, for example `pglite:///data/db`.
- `DATABASE_URL=pglite://memory` keeps it in memory, and loses it on every stop. Use it to try
  things out.

A PGlite install takes no lock, and its telemetry has no database spans. Back it up by stopping the
app and copying the directory: see [Back up and restore](backup.md#with-pglite). The reference
Compose project doesn't use PGlite.

## Migrations

The app migrates its database each time it starts, before it takes any work. Every pending
migration runs in one transaction: one that fails changes nothing, and the app tries again every 5
seconds.
See [Upgrade](upgrade.md).
