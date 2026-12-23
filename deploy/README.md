# Self-hosting Dispand

`compose.yaml` is the reference Compose project: the app's Docker image and PostgreSQL, with their
data in two named volumes. It runs on any host with Docker Compose, behind a reverse proxy that
terminates TLS. To try it on your own computer, `npx dispand self-host` writes this project with its
secrets, starts it on `127.0.0.1` and opens the owner's sign-up (see
[One command, on this machine](../docs/user/self-hosting/install.md#one-command-on-this-machine)).
`compose.https.yaml` is an override that serves it at `https://<DISPAND_HOST>` with Caddy in the
project; `npx dispand self-host --domain <name>` writes it as `compose.override.yaml`.
The guide is in the user docs, in `docs/user/self-hosting/`:

- [Install with Docker Compose](../docs/user/self-hosting/install.md)
- [Environment variables](../docs/user/self-hosting/configuration.md)
- [HTTPS and reverse proxy](../docs/user/self-hosting/reverse-proxy.md)
- [Back up and restore](../docs/user/self-hosting/backup.md)
- [Upgrade](../docs/user/self-hosting/upgrade.md), with how to [verify an image](../docs/user/self-hosting/upgrade.md#verify-an-image)
- [Rotate the secret key](../docs/user/self-hosting/secret-key.md)
- [Database](../docs/user/self-hosting/database.md)
- [Telemetry and health](../docs/user/self-hosting/telemetry.md), with the example stack in [otel/](otel/README.md)
- [Troubleshooting](../docs/user/self-hosting/troubleshooting.md)

Runners have their own folder: [runner/](runner/README.md).

## Runner protocol changes

The app takes a runner whose protocol version lies between the oldest it still serves and its own,
and any update of the app may change both. Update the app first, then each runner that
Harnesses › Runners shows as needing an update: it gives the commands, and the runner keeps its
pairing. See [Update a runner](../docs/user/runners/update.md) and
[Upgrade](../docs/user/self-hosting/upgrade.md#runner-protocol-changes).

## Existing runner placement

The workspace migration keeps runners' credentials. If it rolls back and reports runner IDs, record
a workspace for each in `dispand_runner_workspace_assignments` and start the upgrade again: the
SQL and the steps are in
[Existing runner placement](../docs/user/self-hosting/upgrade.md#existing-runner-placement).
