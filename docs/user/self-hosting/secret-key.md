---
title: Rotate the secret key
description: Change DISPAND_SECRET_KEY on a self-hosted Dispand without losing the secrets it seals, and know what a rotation does and doesn't protect.
editions: [self-hosted]
sidebar:
  order: 7
---

Dispand seals the secrets it stores in its database with `DISPAND_SECRET_KEY` (AES-256-GCM): the
API keys of harnesses, tool headers and tool address parameters you named as secrets, OAuth
sign-ins, the signing secrets of webhook triggers, the install's push keys and the tokens of Jobs. Rotate the key when it leaked or when
someone who knew it left.

`DISPAND_AUTH_SECRET` is a different secret: it signs session cookies and encrypts the
authenticator secrets of two-factor sign-in. Changing it signs everyone out and locks out everyone
who turned two-factor sign-in on (see [Configuration](configuration.md)).

## Rotate the key

1. [Back up](backup.md). The secrets in that dump open only with the old key: keep the old key
   as long as the dump, apart from it.
2. In `.env`, set `DISPAND_SECRET_KEY_PREVIOUS` to the current key, and `DISPAND_SECRET_KEY` to a new
   one (`openssl rand -base64 32`). Then run `docker compose up -d`.

   If you run the [example telemetry stack](telemetry.md#example-stack) and started it with `-f`,
   first add its `COMPOSE_FILE` line to `.env`: without it, this command leaves the stack out and
   the app stops sending telemetry.

3. As it starts, the app seals every stored secret again under the new key and logs
   `secrets.reseal done: every stored secret is under the current key`. Read it with
   `docker compose logs app`.
4. Remove `DISPAND_SECRET_KEY_PREVIOUS` from `.env` and run `docker compose up -d` again.

The previous key only opens. The new key does all the sealing.

## If the log says it left secrets

If the log says `secrets.reseal left secrets the current key doesn't seal: keep
DISPAND_SECRET_KEY_PREVIOUS`, keep `DISPAND_SECRET_KEY_PREVIOUS` in `.env`. Some secrets open under
neither key (a wrong previous key, for example) or couldn't be written. Other secrets may already be sealed under the new key; the ones left are unchanged, and none is deleted. Correct the key and restart: the next start goes on from there.

:::danger[Don't remove the previous key too early]
Removing `DISPAND_SECRET_KEY_PREVIOUS` before the log says `done` loses the secrets it still
protects, as losing the key would.
:::

A previous key of the wrong format stops the start with `DISPAND_SECRET_KEY_PREVIOUS must be 32
bytes, base64`. The same key in both variables makes every start fail with `app.start failed`. A
wrong previous key (right format, wrong value) changes nothing: correct it and restart.

## What a rotation doesn't do

A rotation revokes nothing. It protects what is sealed from then on. If the old key leaked together
with a dump or a copy of the database, every secret in that copy is exposed: the providers' API
keys, the tools' credentials and OAuth sign-ins, the webhooks' signing secrets, the tokens of Jobs still going and the push keys.
Replace each of them where it was made. This page doesn't cover that response.

## If you lose the key

Without a rotation, a lost `DISPAND_SECRET_KEY` can't be recovered. The app still starts, but a
stored secret fails when it is used, with messages such as "The harness's API key couldn't be
opened." or, for a tool named Acme CRM, "Acme CRM's headers couldn't be opened." Enter the keys and
credentials again.
