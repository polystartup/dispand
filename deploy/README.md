# Self-hosting Dispand

`compose.yaml` is the reference Compose project: the app's Docker image from
`ghcr.io/polystartup/dispand` (amd64 and arm64) and PostgreSQL, with their data in two named volumes
(`dispand-files` for attachments, `dispand-postgres` for the database). It runs on any host
with Docker Compose, behind a reverse proxy that terminates TLS.

Every published image (the app's and the runner's) carries an SBOM and signed build provenance.
To run only an image this repository's workflows built from `main`, verify its digest:

```sh
digest="$(docker buildx imagetools inspect ghcr.io/polystartup/dispand:latest --format '{{json .Manifest.Digest}}' | tr -d '"')"
gh attestation verify "oci://ghcr.io/polystartup/dispand@${digest}" -R polystartup/dispand --source-ref refs/heads/main
```

Once it passes, set `DISPAND_IMAGE_TAG=latest@<that digest>` in `.env` (not in the shell, which
would win over it), so Compose runs that digest. Do it again before each update.

## Variables

Compose reads them from the environment or from a `.env` file next to `compose.yaml`. Keep that
file out of version control and readable only by the account that runs Compose.

| Variable | Required | What it is |
| --- | --- | --- |
| `DISPAND_HOST` | yes | The name the app is served at, without a scheme (`dispand.example.com`). The app's URL is `https://<DISPAND_HOST>`. |
| `DISPAND_AUTH_SECRET` | yes | Signs sessions: a random string of at least 32 characters (`openssl rand -base64 32`). |
| `DISPAND_SECRET_KEY` | yes | Seals the secrets stored in the database (API keys, tool headers, tool address query parameters named as secrets, OAuth sign-ins, push keys, Job tokens): 32 bytes, base64 (`openssl rand -base64 32`). Losing it loses those secrets; to change it, see Rotate the secret key. |
| `DISPAND_SECRET_KEY_PREVIOUS` | no | Only while rotating the secret key: the key `DISPAND_SECRET_KEY` held before, which still opens what it sealed. Unset otherwise. |
| `DISPAND_SETUP_CODE` | yes | One-time code asked when the owner account is created on the first visit: a random string of at least 16 characters (`openssl rand -base64 24`). After 5 wrong codes from one address, or 20 in all, every code is refused for 15 minutes. |
| `DISPAND_POSTGRES_PASSWORD` | yes | Password of the `dispand` database user. |
| `DISPAND_IMAGE_TAG` | no | Image tag to run; `latest` by default. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | Where to send traces, metrics and logs over OTLP/HTTP (`http://collector:4318`). Unset: nothing is sent. Logs always also go to the container's output. [otel/](otel/README.md) is an example stack that receives them, with a dashboard and alerts. |
| `OTEL_EXPORTER_OTLP_HEADERS` | no | Headers for the collector, such as its API key (`authorization=Bearer …`). |
| `OTEL_SERVICE_NAME` | no | The service name telemetry carries; `dispand` by default. |
| `DISPAND_TRACE_URL` | no | Where a trace is opened in your tracing tool, an `http(s)` URL with `{traceId}` in it (`https://traces.example.com/trace/{traceId}`). Set, the Audit page links each row's trace id there; unset, it shows the id to copy. |
| `DISPAND_SKILLS_DIRECTORY` | no | The skill directory Stem searches for community skills, an `https` address; `https://skills.sh` when unset. Set it empty to turn the search off. Stem sends it keywords without an approval, each shown in the chat; it is told to use generic words, but nothing checks that, so turn it off if no word of a conversation may leave. Nothing is installed from it without a proposal. |

## Run it

```sh
docker compose pull
docker compose up -d
```

Run them from this folder; run both again to update, after a backup (below). Open
`https://<DISPAND_HOST>` and create the owner account with `DISPAND_SETUP_CODE`.

Dispand needs HTTPS, with HTTP/2 for several tabs. Plain HTTP is for a first try only, on a network
you trust: your password and API keys cross it unencrypted. For that, set `BETTER_AUTH_URL` in
`compose.yaml` to the address you open (`http://<server>:3000`), or signing in is refused. Run
`docker compose up -d` again after changing it.

## Back up and restore

An install's state is its database and its attachments, the two volumes. Back up both before
every `docker compose pull`: the new image migrates the database when it starts, and a migration
may rewrite or delete rows (see Upgrades), so without a backup there is no way back.

Keep the `.env` file, `DISPAND_SECRET_KEY` and `DISPAND_AUTH_SECRET` above all, apart from the
backups (in a password manager, say). The API keys and tool headers in a dump are sealed with
`DISPAND_SECRET_KEY`: a dump without it opens no stored secret, and whoever holds both opens them
all. Without `DISPAND_AUTH_SECRET`, every session ends and people sign in again.

Back up from this folder. The app stops for the time it takes, so the database and the files
match:

```sh
docker compose stop app
docker compose exec -T postgres pg_dump -U dispand -d dispand -Fc > dispand.dump
docker compose run --rm --no-deps -T --entrypoint tar app -czf - -C /data . > dispand-files.tar.gz
docker compose start app
```

Each run replaces the files of the one before, even when a command fails: once all four have
succeeded, copy the two files elsewhere, together.

Restore onto empty volumes: on a new host, with the same `DISPAND_SECRET_KEY` and
`DISPAND_AUTH_SECRET` in its `.env` (the dump holds no database password, so
`DISPAND_POSTGRES_PASSWORD` may be new), or here once `docker compose down -v` has deleted the
install's volumes for good. The app starts only once both restores have succeeded:

```sh
docker compose up -d --wait postgres &&
  docker compose exec -T postgres pg_restore -U dispand -d dispand --single-transaction < dispand.dump &&
  docker compose run --rm --no-deps -T --entrypoint tar app -xzf - -C /data < dispand-files.tar.gz &&
  docker compose up -d
```

Restore with the image the backup was taken with, or a later one: an older image doesn't know a
newer schema. To go back after an update, note the running image's commit before pulling
(`docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(docker compose ps -q app)"`),
and restore with `DISPAND_IMAGE_TAG=sha-<its first 7 characters>`.

A snapshot of the volumes, taken with the stack stopped, works too. It restores only under the
PostgreSQL major version `compose.yaml` pins, where a dump also restores under a later one:

```sh
docker compose stop
docker compose run --rm --no-deps -T --entrypoint tar postgres -czf - -C /var/lib/postgresql . > dispand-postgres.tar.gz
docker compose run --rm --no-deps -T --entrypoint tar app -czf - -C /data . > dispand-files.tar.gz
docker compose start
```

It goes back onto empty volumes before anything starts (PostgreSQL started first would make a new
database under the files), with the `DISPAND_POSTGRES_PASSWORD` it was taken with: a snapshot
holds the database's password, so a new one is refused.

```sh
docker compose run --rm --no-deps -T --entrypoint tar postgres -xzf - -C /var/lib/postgresql < dispand-postgres.tar.gz &&
  docker compose run --rm --no-deps -T --entrypoint tar app -xzf - -C /data < dispand-files.tar.gz &&
  docker compose up -d
```

With PGlite (`DATABASE_URL=pglite:///<directory>`), the database is that directory. Stop the app
(PGlite holds its files open, so a copy taken while it runs may be torn), copy the directory and
`DISPAND_FILES_DIR`, and start it again. Restore by putting both copies back while it is stopped.

Rehearse a restore once, so you know the backups work. A Compose project of another name has
volumes of its own, so this leaves the install untouched:

```sh
docker compose -p dispand-check up -d --wait postgres
docker compose -p dispand-check exec -T postgres pg_restore -U dispand -d dispand --single-transaction < dispand.dump
docker compose -p dispand-check exec postgres psql -U dispand -d dispand -c 'select (select count(*) from "user") as people, (select count(*) from runs) as jobs'
docker compose -p dispand-check down
docker volume rm dispand-check_dispand-postgres
```

`/api/health` answers 200 while the app is up: its database answers and its scheduler
completed a tick in the last 5 minutes. Compose marks the container unhealthy otherwise
(`docker compose ps`).
In the app, a workspace's managers see the same tick on the System page of the account menu, with the
workspace's runners and their protocol against the server's, and the poll triggers whose latest
poll failed.

## Rotate the secret key

To change `DISPAND_SECRET_KEY` (it leaked, or someone who knew it left), keep the old key for a
start, as `DISPAND_SECRET_KEY_PREVIOUS`:

1. Back up (above). The secrets in that dump open only with the old key: keep it as long as the
   dump, apart from it.
2. In `.env`, set `DISPAND_SECRET_KEY_PREVIOUS` to the current key and `DISPAND_SECRET_KEY` to a
   new one (`openssl rand -base64 32`), then run `docker compose up -d`.
3. As it starts, the app seals every stored secret again under the new key, and logs
   `secrets.reseal done: every stored secret is under the current key` (`docker compose logs app`).
4. Remove `DISPAND_SECRET_KEY_PREVIOUS` from `.env` and run `docker compose up -d` again.

If the log says `secrets.reseal left secrets the current key doesn't seal` instead, keep
`DISPAND_SECRET_KEY_PREVIOUS`: some secrets open under neither key (a wrong previous key, say) or
couldn't be written. Nothing was changed or deleted: correct the key and start again, and the
next start goes on from there. Removing the previous key before then loses those secrets, as
losing the key would. A dump taken before a rotation restores the same way: with its key as
`DISPAND_SECRET_KEY_PREVIOUS`.

A rotation revokes nothing: it protects what is sealed from then on. If the old key leaked with a
dump or a copy of the database, every secret in that copy is exposed (providers' API keys, tools'
credentials and OAuth sign-ins, the tokens of Jobs still going, the push keys) and has to be
replaced where it was made. This guide doesn't cover that incident response.

## One app per database

The app holds its database while it runs (a PostgreSQL advisory lock), so its engine is the
database's only one. A second app started on the same database exits at once with code 1,
logging `another Dispand process runs on this database: this one stops`. If PostgreSQL restarts,
ends the app's connection or stops answering on it for about 20 s (a lost host, a failover), the
app logs `database lock lost` and exits the same way, for its supervisor to start it again (the
reference deployment's `restart: unless-stopped`): another app may take the lock at once, and two
must never run on one database. An app whose host died
holds the lock until PostgreSQL gives up on its connection, within about 15 s. If an app still
refuses to start while no other runs (a proxy in between can keep that connection open), end that
connection, connected to the app's database (for the reference deployment,
`docker compose exec postgres psql -U dispand -d dispand`):

```sql
SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = 6580595
  AND objid = 1885433444 AND objsubid = 1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database());
```

That lock, and the statements the app runs most (named prepared statements, which PostgreSQL
keeps per connection), need the app's connections to be its own: connect it to PostgreSQL
directly, as the reference deployment does, or through a pooler in session mode, never in
transaction mode.

## Upgrades

Dispand is a prototype with no production data, so upgrades are plain rewrites: a migration
that gives rows a workspace puts every existing row in the install's workspace when it has
exactly one, and otherwise deletes those rows. Where that would put two rows under one key (two
people's workspace settings, two tools of one name, two built-in skill packages), it keeps one,
the organization owner's when there is one, and deletes the others. Settings deleted this way go
back to their defaults; set them again after the upgrade. Tools connected by OAuth are signed
out and their actions ask again: connect them again, knowing that the account then serves the
whole workspace. The files limit becomes the organization's and starts again at 10 GiB: set it again
after the upgrade.

## Runner protocol changes

The app takes a runner whose protocol version lies between the oldest it still serves
(`OLDEST_PROTOCOL_VERSION`) and its own (`PROTOCOL_VERSION`), and any update of the app may change
both. The app refuses a runner older than that range with HTTP 426 and a newer one with HTTP 400,
and Harnesses › Runners shows either as needing an update, with the commands that update
it. A refused runner keeps retrying, and no session reaches it until it speaks a version the app
takes.

For a container runner, Harnesses › Runners names the runner image built from the app's own commit
(`ghcr.io/polystartup/dispand-runner:sha-<its first 7 characters>`), which speaks the app's protocol
by construction; an app built without a recorded commit names `latest`.

Update the app first (Run it, above), then each runner:

| Runner | How it updates |
|---|---|
| Installed with `install.sh` | Harnesses › Runners, open it, **Update runner** when offered. Or, on its machine: `curl -fsSL https://<your Dispand>/runner/install.sh \| sh -s -- --update`. Both install the build your app serves. |
| [Docker Compose](runner/compose/README.md) | In its folder: pull the image Harnesses › Runners names, set it as `DISPAND_RUNNER_IMAGE` in `.env` (and tag it `ghcr.io/polystartup/dispand-runner:latest`, for a `compose.yaml` that runs `latest`), then `docker compose up -d --pull never -t 30` (Harnesses › Runners shows the command) |
| A VM set up by [`cloud-init.sh`](runner/README.md) (any cloud, AWS, Azure, Google Cloud, Oracle Cloud, DigitalOcean, Linode, the VM images) | On the VM: `sudo docker pull` the image Harnesses › Runners names (and tag it `ghcr.io/polystartup/dispand-runner:latest`, for an older script), `sudo docker stop -t 30 dispand-runner`, `sudo docker rm dispand-runner`, then run `cloud-init.sh` again with the image as `DISPAND_RUNNER_IMAGE` (Harnesses › Runners shows the command) |
| A container you started with `docker run` | Pull the image, `docker stop -t 30` the container, remove it and run it again with the same volume and options |
| Built from source and started by hand | Build the app's commit and restart it |

The volume or the config directory keeps the pairing, so nothing is paired again. Give a runner the
time to stop (it takes up to 10 s): killed, it loses the output it hadn't saved yet.

Protocol 43 (a session's messages and answers count as delivered once the runner says it took
them): every session running when its runner updates resumes once from its CLI session, carrying
what it was sent since it started, as any runner restart does.

The container runner's `latest` image and the app's are published separately from `main`, so one
can be ahead for a while: run the image Harnesses › Runners names rather than `latest`. A runner still refused
after an update logs which way: on 426 it is behind; on 400 it is usually ahead of the app, and
Harnesses › Runners shows it as needing an update once it has tried. A 400 that stays with the runner on the
image Harnesses › Runners names has another cause: check what the [reverse proxy](#reverse-proxy) must pass to
`/runner/ws`.

An install that holds the app at a `sha-<sha>` tag (`DISPAND_IMAGE_TAG`) names the runner image of
the same commit in Harnesses › Runners, so its container runners follow it with the commands shown there.

## Existing runner placement

The workspace migration preserves runner credentials. Installations with one workspace upgrade automatically.
If existing agents and job history identify different workspaces for a runner, or several workspaces
could own an unused runner, the migration rolls back and reports the affected runner IDs. The
previous version can still use the database. For the reference deployment, `docker compose logs postgres`
shows the database error and runner IDs. Open its database shell with
`docker compose exec postgres psql -U dispand -d dispand`.

Look up the runner and workspace names before assigning an ID.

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

Retry the upgrade after recording each choice. A runner with active sessions can be assigned only
to their workspace. If it is serving several workspaces, finish those sessions on the previous version
before retrying. To revise a choice before the migration succeeds, update the mapping. PGlite uses
the same SQL with its data directory opened exclusively by the administrator.

## Reverse proxy

The app listens on port 3000 over plain HTTP. Put a reverse proxy in front of it that:

- terminates TLS for `DISPAND_HOST` and forwards to port 3000;
- uses TLS 1.3 and offers and prefers the hybrid post-quantum key exchange X25519MLKEM768, as TLS
  libraries do by default from OpenSSL 3.5 and Go 1.24 on (current Caddy releases, or nginx and
  HAProxy built against OpenSSL 3.5 or later, left at their default groups), keeps TLS 1.2 only as
  a fallback for older clients (it has no post-quantum exchange) and nothing older, and sends
  `Strict-Transport-Security`. A connection is protected by the hybrid exchange only when it
  actually negotiates it, which also takes a client that offers it: `openssl s_client -connect
  <DISPAND_HOST>:443` (OpenSSL 3.5 or later) prints the group it negotiated
  ([the cryptography Dispand uses](../docs/security/cryptography.md));
- sets `X-Real-IP` to the client address it saw, overwriting any value the client sent: the app
  reads that header alone for its sign-in rate limit;
- supports WebSockets on `/runner/ws`, where runners connect, and passes their `Authorization`
  and `Dispand-Protocol` headers on;
- turns response buffering off and allows a read timeout above 30 s: run and question streams
  are server-sent events with a heartbeat every 25 s, and a runner pings its WebSocket as often;
- keeps an idle connection to the app for 2 minutes at most, as Caddy, nginx and Traefik do by default:
  the app closes it after 2 min 30 s, and a request sent at that moment fails with a 502;
- serves HTTP/2, so several browser tabs with live streams don't exhaust the browser's
  connections.

Nothing but the proxy may reach port 3000. `compose.yaml` publishes it on every interface of the
host: bind the mapping to the address only the proxy uses (`127.0.0.1:3000:3000` when the proxy runs
on the same host), or firewall the port. Ports published by Docker bypass host firewalls such as
ufw, so a firewall rule alone may not close it. A client reaching the port directly could choose its own `X-Real-IP`.
