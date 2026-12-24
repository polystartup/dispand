---
title: Troubleshooting
description: Fix a self-hosted Dispand that won't start, refuses sign-in or setup, answers 413 or 502 behind a proxy, or reports a lost lock or unreadable secrets.
editions: [self-hosted]
sidebar:
  order: 10
---

Start with the log of the app:

```sh
docker compose logs app
```

and the state of the containers with `docker compose ps`. For runners, see
[Troubleshooting runners](../runners/troubleshooting.md).

## The project won't start

**Compose refuses to start and names a required variable.** One of `DISPAND_HOST`, `DISPAND_AUTH_SECRET`,
`DISPAND_SECRET_KEY`, `DISPAND_SETUP_CODE` or `DISPAND_POSTGRES_PASSWORD` isn't in `.env`, or you
run Compose from a folder without it. The message names the variable. See
[Install with Docker Compose](install.md#install-by-hand).

**The log says `Missing settings: ...`.** The app got no value for the names listed (for example
`DATABASE_URL` when you changed it in `compose.override.yaml`) and exits. Compose starts it again and it exits
again, until you fix the file and run `docker compose up -d`.

**The log names a variable and says it is wrong.** These stop the app the same way:

| Message | Fix |
| --- | --- |
| `DISPAND_SETUP_CODE must be at least 16 characters` | Use a longer code. |
| `DISPAND_SECRET_KEY must be 32 bytes, base64` | Use `openssl rand -base64 32`, which gives 44 characters ending in `=`. |
| `DISPAND_SECRET_KEY_PREVIOUS must be 32 bytes, base64` | The same, or leave it empty. |
| `DISPAND_TRACE_URL must be an http(s) URL with {traceId} in it` | Give a full address with `{traceId}`, or leave it empty. |
| `DISPAND_SKILLS_DIRECTORY must be an https address with no credentials, query or fragment, or empty to turn the skill search off` | Fix the address, or set it empty. |
| `GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET must be set together, or neither` | Set both, or remove both. |
| `MICROSOFT_OAUTH_CLIENT_ID and MICROSOFT_OAUTH_CLIENT_SECRET must be set together, or neither` | Set both, or remove both. |

**The log repeats `app.start failed`.** The app couldn't open or migrate the database. It tries
again every 5 seconds. The record names only the kind of error (and the database's error code, when
there is one): read `docker compose logs postgres` for the message. A database that is still
starting is the usual reason, and it clears by itself. The same key in `DISPAND_SECRET_KEY` and
`DISPAND_SECRET_KEY_PREVIOUS` also causes it.

**The log says `another Dispand process runs on this database: this one stops`, or
`database lock lost`.** Two apps must never share a database, and the app exits when it can't hold
its lock. Stop the other app, or wait for the container to restart. If no other app runs, see
[The app refuses to start while no other runs](database.md#the-app-refuses-to-start-while-no-other-runs).

**`docker compose ps` shows `app` as unhealthy.** Open `/api/health` and read the answer: see
[Telemetry and health](telemetry.md#health-check). `stale` means the scheduler stopped ticking: read the log.

**A migration fails while upgrading.** The app repeats `app.start failed`, and the database's log
(`docker compose logs postgres`) holds the error and the statement that failed. Every pending
migration runs in one transaction, so a failed migration leaves the database as it was. Go back to
the image you ran before (see [Upgrade](upgrade.md#upgrade)) and open an issue on the
[repository](https://github.com/polystartup/dispand/issues).

## The first visit

**There is no setup screen: you see the sign-in page.** An owner account already exists. Sign in with it.
A forgotten password, the owner's included, is set again with the setup code, from **Forgot password?** on the sign-in page: see [Your account](../workspace/account.md#what-an-account-cant-do).

**"Could not create the account. Check the details and try again."** The setup code doesn't match
`DISPAND_SETUP_CODE` of the running container, or an account already exists. Check the value:

```sh
docker compose exec app printenv DISPAND_SETUP_CODE
```

**"Too many attempts. Wait a moment and try again."** Five wrong codes from one address block that
address, and 20 in all block every address, until 15 minutes after the first wrong code, even with
the right code. Restarting the app clears the counts: `docker compose restart app`.

## Sign-in is refused

**"Something went wrong. Try again." when you sign in, at an address other than the one in
`DISPAND_HOST`.** The app trusts one address for sign-in: `https://<DISPAND_HOST>`. A sign-in from
another origin (an IP address, a plain `http://` address, another name) is refused. Open the address
of `DISPAND_HOST`, or for a first try on plain HTTP, set `BETTER_AUTH_URL` as described in
[Plain HTTP for a first try](reverse-proxy.md#plain-http-for-a-first-try). Setup from such an
address still creates the owner account, then puts you on the sign-in page, where signing in fails
the same way until you open the right address.

**"Wrong email or password."** Check the address and the password. A person who was deleted can't
sign in: see [People and roles](../workspace/people.md).

**"Too many attempts. Wait a moment and try again."** Sign-in attempts are rate limited per client
address, which the app reads from the `X-Real-IP` header your proxy sets: see
[HTTPS and reverse proxy](reverse-proxy.md#what-the-proxy-must-do).

**Everyone was signed out.** `DISPAND_AUTH_SECRET` changed or was lost. People sign in again.

## Through the reverse proxy

### A 413 from the proxy

File uploads, skill changes or a runner tool's files fail with a 413 (or "request entity too
large"). The proxy's body limit is below what the app takes: 11 MiB for uploads and skills and
about 268 MiB for `/mcp/job/files`. Some proxies allow only 1 MiB by default. Raise the limit: see
[Request sizes](reverse-proxy.md#request-sizes). The app answers 413 itself when a body is over its cap,
and 411 when a body arrives without a length (chunked).

### Every request gets a 502

The proxy can't reach the app. Check, in order:

- `docker compose ps` shows `app` as `healthy`. If not, read its log (above).
- With a proxy on the host, `curl -fsS http://127.0.0.1:3000/api/health` answers on the host (with
  the port you publish in place of 3000), and the proxy points at that port.
- With a proxy in a container, `127.0.0.1` is the proxy's own container: the proxy must share a
  network with `app` and point at `app:3000`. See
  [A proxy in a container](reverse-proxy.md#a-proxy-in-a-container).

### An occasional 502

A request fails with a 502 once in a while, on a quiet connection. The proxy keeps idle connections
to the app longer than the app does (150 seconds). Set the proxy's idle upstream timeout to 2
minutes or less.

### Streams stall, or live updates are late

Responses are buffered, or the read timeout is under 30 seconds. Turn buffering off and raise the
timeout above 30 seconds. See [HTTPS and reverse proxy](reverse-proxy.md#what-the-proxy-must-do).

### The certificate doesn't arrive

`npx dispand self-host --domain` says that the address "didn't answer with a valid certificate", or
the browser warns about the certificate. In the install's folder, `docker compose logs caddy` says
why Caddy couldn't get it. Most often:

- The name doesn't point to this machine yet: its DNS record is missing, wrong, or not yet seen
  everywhere. An AAAA record (IPv6) that points elsewhere fails as well, even when the A record is
  right.
- Ports 80 and 443 aren't reachable from the internet: a firewall of the machine or of the cloud,
  or a router that doesn't forward them.

Caddy keeps trying on its own, waiting longer each time. Once fixed, run the command again: it keeps
the install and waits for the certificate.

### A runner can't connect

The proxy must pass WebSockets on `/runner/ws` with the `Authorization` and `Dispand-Protocol`
headers. A runner refused with HTTP 426 is behind the app and one refused with 400 is usually
ahead of it: see [Update a runner](../runners/update.md). A 400 that stays once the runner runs the
image the app names points to the proxy.

## Stored secrets and files

**"The harness's API key couldn't be opened." or "Acme CRM's headers couldn't be opened."** The app
runs with a `DISPAND_SECRET_KEY` that didn't seal those secrets: the key was changed or lost. If you
still have the old key, put it in `DISPAND_SECRET_KEY_PREVIOUS` and restart: see
[Rotate the secret key](secret-key.md). Otherwise enter the keys again.

**"This file can't be kept: with it, Dispand's files would pass ... MiB"** The organization's
files quota is reached. The organization owner raises it in the account menu, then **Harnesses**,
in the **Files** section. See [Files](../data/files.md).

**The disk fills up.** Attachments are in the `dispand-files` volume and the database in
`dispand-postgres`, which Docker lists as `dispand_dispand-files` and `dispand_dispand-postgres`.
Check which one grows with `docker system df -v`, and compare the files quota
with the free disk. Old content is removed by [data retention](../workspace/retention.md).

## Still stuck

Search the [issues](https://github.com/polystartup/dispand/issues) of the repository, and open one
with the app's log lines (they hold no content or secrets) and the version of the image
(`docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(docker compose ps -q app)"`).
Read lines of the database's log before you share them: it logs the statements that failed, which
can hold values.
