---
title: Environment variables
description: Every environment variable of a self-hosted Dispand, in the Compose project and in the app, with its default, format and effect.
editions: [self-hosted]
sidebar:
  order: 4
---

A self-hosted install is configured with environment variables only. There are two layers:

1. **The Compose project** reads `.env` (or the shell's environment) and passes some variables to the
   app container under the names the app expects.
2. **The app** reads its variables once, at start. A missing or wrong value stops the app at once:
   it prints which variable and exits, and `restart: unless-stopped` starts it again, until the
   value is fixed.

:::caution[Compose passes only what it lists]
`compose.yaml` hands the container only the variables in its `environment:` section. A variable
that the app reads but the file doesn't list (such as `PORT`, `HOST` or `OTEL_SDK_DISABLED`) has
no effect until you add it to the `environment:` of `app` in `compose.override.yaml` (below).
:::

After you change `.env` or `compose.override.yaml`, run `docker compose up -d` again from the same
folder. A variable set in the shell wins over the same variable in `.env`.

## Your changes to the Compose project

Keep `compose.yaml` as the repository has it, and put your changes in `compose.override.yaml`, next
to it. Compose reads that file on top of `compose.yaml` by itself, and `git pull` then updates
`compose.yaml` without touching your changes (see [Upgrade](upgrade.md#upgrade)). For example:

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:3000:3000"
    environment:
      OTEL_SDK_DISABLED: "true"
```

- An `environment:` entry replaces the one of the same name in `compose.yaml`, or adds it.
- A `ports:` list is added to the one in `compose.yaml`, so replacing it needs `!override` and
  removing it needs `!reset []`. Both need Docker Compose 2.24.4 or later.
- Once `COMPOSE_FILE` in `.env` (or `-f` in a command) names the files, Compose reads only those:
  name `compose.override.yaml` too, as the [example telemetry stack](telemetry.md#example-stack) does.

`docker compose config` prints the result of all the files.

## Variables of the Compose project

These go in `.env`.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `DISPAND_HOST` | yes | none | The name the app is served at, without a scheme (`dispand.example.com`). The app's public address becomes `https://<DISPAND_HOST>`. |
| `DISPAND_AUTH_SECRET` | yes | none | Signs session cookies. Use a random string of at least 32 characters (`openssl rand -base64 32`). It also encrypts the authenticator secrets of two-factor sign-in. Losing or changing it signs everyone out and locks out everyone who turned two-factor sign-in on, until a [reset with the setup code](../workspace/account.md#what-an-account-cant-do) turns it off. |
| `DISPAND_SECRET_KEY` | yes | none | Seals the secrets stored in the database: 32 bytes in base64 (`openssl rand -base64 32`). See [Rotate the secret key](secret-key.md). |
| `DISPAND_SECRET_KEY_PREVIOUS` | no | unset | Only while you rotate the secret key: the key `DISPAND_SECRET_KEY` held before. |
| `DISPAND_SETUP_CODE` | yes | none | The code the first visit asks for when you create the owner account. It also resets any account's password, so keep it as secret as the owner's password. At least 16 characters. Required at every start. |
| `DISPAND_POSTGRES_PASSWORD` | yes | none | The password of the `dispand` database user. Use letters and digits only. PostgreSQL reads it only when its data directory is empty, on the first start: changing it later in `.env` doesn't change the database's password. |
| `DISPAND_IMAGE_TAG` | no | `latest` | The tag of the app image. See [Upgrade](upgrade.md#choose-and-verify-an-image). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | unset | Where to send traces, metrics and logs over OTLP/HTTP, such as `http://collector:4318`. Unset: nothing is sent. |
| `OTEL_EXPORTER_OTLP_HEADERS` | no | unset | Headers for that endpoint, such as an API key (`authorization=Bearer ...`). |
| `OTEL_SERVICE_NAME` | no | `dispand` | The service name that telemetry carries. |
| `DISPAND_TRACE_URL` | no | unset | Where a trace opens in your tracing tool: an `http` or `https` address with `{traceId}` in it (`https://traces.example.com/trace/{traceId}`). Set, **Audit** links each row's trace id there. Unset, **Audit** shows the id with a copy button. |
| `DISPAND_SKILLS_DIRECTORY` | no | `https://skills.sh` | The skill directory Stem searches for community skills. An `https` address with no credentials, query or fragment. Set it to an empty value (`DISPAND_SKILLS_DIRECTORY=`) to turn the search off. Each search runs without approval and sends its words there, shown in the conversation's row of the call; nothing is installed from it without a proposal. See [Skills](../tools/skills.md). |
| `DISPAND_MAIL_SMTP` | no | `on` | Whether mailboxes connected by IMAP may send mail. Set it to `off` when your network blocks the outgoing mail ports 465 and 587: mail tools then don't offer **Send a message**, and people send their drafts from their mail app. See [Mail by IMAP](../tools/imap.md). |
| `GOOGLE_OAUTH_CLIENT_ID` | no | unset | A Google Cloud OAuth client this install provides for the Google tools of the catalog (**Gmail**, **Google Calendar**, **Google Drive**, **Google Docs**, **Google Sheets**), so people can connect them without creating their own. Set it with `GOOGLE_OAUTH_CLIENT_SECRET`, or neither. Workspaces see only that a client is provided, and one a workspace enters is used instead. See [Gmail](../tools/gmail.md#a-client-the-install-provides). |
| `GOOGLE_OAUTH_CLIENT_SECRET` | no | unset | The secret of that client. It is sent only to Google, never shown in the app. |
| `MICROSOFT_OAUTH_CLIENT_ID` | no | unset | The application (client) id of a Microsoft Entra app this install provides for the **Microsoft mail** and **Microsoft calendar** tools, so people can connect it without registering their own. Set it with `MICROSOFT_OAUTH_CLIENT_SECRET`, or neither. See [Microsoft mail](../tools/microsoft-mail.md#a-client-the-install-provides). |
| `MICROSOFT_OAUTH_CLIENT_SECRET` | no | unset | A client secret of that app. It is sent only to Microsoft's sign-in, never shown in the app. |
| `SLACK_OAUTH_CLIENT_ID`, `HUBSPOT_OAUTH_CLIENT_ID`, `ASANA_OAUTH_CLIENT_ID`, `DROPBOX_OAUTH_CLIENT_ID`, `BOX_OAUTH_CLIENT_ID`, `ZOOM_OAUTH_CLIENT_ID`, `DOCUSIGN_OAUTH_CLIENT_ID` | no | unset | An OAuth client this install provides for that vendor's catalog tool, as `GOOGLE_OAUTH_CLIENT_ID` does for Google's. Set each with its `_SECRET`, or neither. See [A client the install provides](../tools/tools.md#a-client-the-install-provides). |
| `SLACK_OAUTH_CLIENT_SECRET`, `HUBSPOT_OAUTH_CLIENT_SECRET`, `ASANA_OAUTH_CLIENT_SECRET`, `DROPBOX_OAUTH_CLIENT_SECRET`, `BOX_OAUTH_CLIENT_SECRET`, `ZOOM_OAUTH_CLIENT_SECRET`, `DOCUSIGN_OAUTH_CLIENT_SECRET` | no | unset | The secret of that client. It is sent only to that vendor, never shown in the app. |
| `COMPOSE_FILE` | only with the telemetry example | `compose.yaml` and `compose.override.yaml` | The files Compose reads, separated by `:`. The [example stack](telemetry.md#example-stack) adds its own. |
| `OIDC_ISSUER` | no | unset | The issuer of an OpenID Connect provider people may sign in with besides their password: its `https` address, such as `https://id.example.com`. Set the four `OIDC_` variables, or none. See [Sign in with an identity provider](#sign-in-with-an-identity-provider). |
| `OIDC_CLIENT_ID` | no | unset | The id of the client you registered for Dispand at that provider. |
| `OIDC_CLIENT_SECRET` | no | unset | The secret of that client. It is sent only to the provider, never shown in the app. |
| `OIDC_NAME` | no | unset | The provider's name, as people know it. |
| `DISPAND_GRAFANA_PASSWORD` | only with the telemetry example | none | The Grafana admin password of the [example stack](telemetry.md#example-stack). |

Compose maps these names onto the app's: `DISPAND_HOST` becomes `BETTER_AUTH_URL`,
`DISPAND_AUTH_SECRET` becomes `BETTER_AUTH_SECRET`, and `DISPAND_POSTGRES_PASSWORD` is put into
`DATABASE_URL`. `DISPAND_FILES_DIR` is fixed to `/data/files` in `compose.yaml`.

## Variables the app reads

These are the names inside the container. When the table says "Compose", set the matching
Compose-level variable above instead.

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | none | The database: `postgres://user:password@host:5432/name`, or `pglite:///<directory>` for the embedded PGlite. Compose builds it. See [Database](database.md). |
| `BETTER_AUTH_URL` | yes | none | The app's public address. It must be the address the browser uses: it is the only origin the app trusts for sign-in, `https://` turns on secure cookies, and OAuth callbacks and push notifications use it. Compose builds it from `DISPAND_HOST`. |
| `BETTER_AUTH_SECRET` | yes | none | Signs session cookies and encrypts the authenticator secrets of two-factor sign-in. Changing it locks out everyone who turned two-factor sign-in on: a [reset with the setup code](../workspace/account.md#what-an-account-cant-do) gets them back in. Compose: `DISPAND_AUTH_SECRET`. |
| `DISPAND_SETUP_CODE` | yes | none | At least 16 characters, or the start fails with `DISPAND_SETUP_CODE must be at least 16 characters`. |
| `DISPAND_SECRET_KEY` | yes | none | Exactly 32 bytes in strict base64: 43 characters then `=`, as `openssl rand -base64 32` prints. Otherwise the start fails with `DISPAND_SECRET_KEY must be 32 bytes, base64`. |
| `DISPAND_SECRET_KEY_PREVIOUS` | no | unset | The same format, or the start fails with `DISPAND_SECRET_KEY_PREVIOUS must be 32 bytes, base64`. An empty value counts as unset. It only opens: the new key seals. The same key in both fails every start with `app.start failed`. |
| `DISPAND_FILES_DIR` | yes | `/data/files` in Compose | Where attachment files are stored. |
| `PORT` | no | `3000` | The port the app listens on. The image sets it. |
| `HOST` | no | all interfaces | The address the app listens on. |
| `DISPAND_TRACE_URL` | no | unset | As above. A wrong value fails the start with `DISPAND_TRACE_URL must be an http(s) URL with {traceId} in it`. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` and the other vendors' pairs | no | unset | As above. Set only one of a pair and the start fails with `GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET must be set together, or neither` (the pair's own names). Empty values count as unset. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_NAME` | no | unset | As above. Set only some of them and the start fails with `OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_NAME must be set together, or none of them`. An issuer that isn't an `https` address fails it with `OIDC_ISSUER must be an https URL`. Empty values count as unset. |
| `DISPAND_MAIL_SMTP` | no | `on` | As above. A value other than `on` or `off` fails the start with `DISPAND_MAIL_SMTP must be on or off`. |
| `DISPAND_SKILLS_DIRECTORY` | no | `https://skills.sh` | As above. A wrong value fails the start with `DISPAND_SKILLS_DIRECTORY must be an https address with no credentials, query or fragment, or empty to turn the skill search off`. |

When a required variable is missing, the app prints `Missing settings: <names>` and exits. Like the
errors above, this happens before the app listens, and Compose's `restart: unless-stopped` starts it
again until the value is there.

The image sets `NODE_ENV=production`, but the app's mode comes from how it was built, not from
that variable: a published image always behaves as production. A few variables that exist only for
Dispand's own tests are ignored in the image.

## Sign in with an identity provider

The four `OIDC_` variables name one OpenID Connect provider. Once they are set, the sign-in page
shows a **Continue with** button after the form, with the name you gave in `OIDC_NAME` (**Continue
with Acme ID**, say), and **Your profile** shows a row for it under **Sign-in methods**. The button is
plain text, with no logo. With none of the variables set, the pages show nothing new.

At the provider, register a confidential web client that uses the authorization code flow, with this
callback URL:

```text
https://dispand.example.com/api/auth/callback/oidc
```

It is `BETTER_AUTH_URL` followed by `/api/auth/callback/oidc`. The provider must:

- publish its discovery document at `<OIDC_ISSUER>/.well-known/openid-configuration`;
- accept the client's secret in the body of the token request (`client_secret_post`);
- answer the scopes `openid email profile` with `email` and `email_verified`.

A provider creates no account by itself. An invited person with no account can choose **Continue
with** on the [invitation page](../workspace/people.md#what-the-invited-person-does): the provider
must give the invited address, marked verified, and they still choose a password. A person who already
has an account links the provider to it with their password, and the provider must give the same
address as the account's, marked verified. Everyone keeps their password, so they can still sign in while the provider is down or after you remove the
variables. A person who turned two-factor sign-in on signs in with their password and code: the provider alone doesn't sign them in.

A [password reset with the setup code](../workspace/account.md#what-an-account-cant-do) also unlinks
the account's provider. The person links it again with the new password.

Changing `OIDC_ISSUER` unlinks everyone from the old provider: they sign in with their password and
link the new one. **Your profile** still shows the old link: choose **Unlink** first, then **Link**.

Removing someone at the provider doesn't sign them out of Dispand. It only stops new sign-ins through
the provider: their sessions last until they end (up to 7 days) and their password still signs in. To
end their access, remove them in [People](../workspace/people.md).

## Telemetry variables

Telemetry is off until an OTLP endpoint is set. These names are the standard OpenTelemetry ones.
Compose passes `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_SERVICE_NAME`
(listed above); add the others to `compose.override.yaml` if you need them.
See [Telemetry and health](telemetry.md).

| Variable | Default | What it does |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Turns on traces, metrics and logs over OTLP/HTTP. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | unset | Turn on one signal each, with its own address. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Headers sent with every export. |
| `OTEL_SERVICE_NAME` | `dispand` | The `service.name` of everything exported. |
| `OTEL_SDK_DISABLED` | unset | `true` stops all export. Logs are still printed to the container's output. |
| `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BLRP_SCHEDULE_DELAY` | SDK defaults | Milliseconds between exports of traces and logs. A positive integer. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Milliseconds between exports of metrics. A positive integer. |

## Database connection options

The database is reached with `node-postgres`, so its standard options work in `DATABASE_URL` or in
the environment. For TLS to the database, add `sslmode` to `DATABASE_URL` or set `PGSSLMODE` (add
it to `compose.override.yaml` first). The reference deployment doesn't encrypt the traffic between the two
containers: it stays on the project's internal network.

## Variables of runners

Runners have their own variables (`DISPAND_RUNNER_IMAGE` and others). They
are set on the runner's machine, not on the server: see [Runner configuration](../runners/config.md).
