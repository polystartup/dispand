---
title: Telemetry and health
description: Check a self-hosted Dispand's health, read its logs, send traces, metrics and logs over OTLP, and run the example monitoring stack.
editions: [self-hosted]
sidebar:
  order: 9
---

This page covers how to tell whether the install is well, and how to send what it knows about
itself to a monitoring stack. Telemetry never carries content: no prompts, messages, table values,
tool arguments or results, error messages, headers, URL queries or secrets.

## Health check

`GET /api/health` answers:

| Answer | Meaning |
| --- | --- |
| `200 ok` or `200 ok: last scheduler tick <n> s ago` | The app is started, its database answers and its scheduler ticked in the last 5 minutes. |
| `503 stale: last scheduler tick <n> s ago` | No scheduler tick completed in the last 5 minutes: schedules and polls aren't running. |
| `503 unavailable` | The app hasn't started, or the database doesn't answer. |

The body never holds error text. The route sends `cache-control: no-store`, and makes no log or
trace of its own. Compose runs the same check every 30 seconds, so `docker compose ps` shows the
`app` as `unhealthy` when it fails (after 3 failures in a row, with a 20 second grace at start).

In the app, a workspace's managers see the same facts in the account menu, then **System**: see
[System](../workspace/system.md).

## Logs

The app prints structured log records to its output, whatever the telemetry settings:

```sh
docker compose logs app
```

Records carry an event name, the kind of error, and ids. They never carry an error's text, a
secret or content. They are also sent over OTLP when an endpoint is set. Messages you may meet:

| Log line | Meaning |
| --- | --- |
| `Missing settings: <names>`, `DISPAND_SETUP_CODE must be ...`, `DISPAND_SECRET_KEY must be ...` | A variable is missing or wrong. The app exits before it listens, and Compose starts it again. See [Environment variables](configuration.md). |
| `app.start failed` | The app couldn't start: the database isn't up yet, or a migration failed. It retries every 5 seconds. The record names the kind of error; `docker compose logs postgres` has the database's side. |
| `another Dispand process runs on this database: this one stops` | Another app holds the database. The process exits with code 1. See [Database](database.md#one-app-per-database). |
| `database lock lost` | The app lost its lock on the database and exits for its supervisor to restart it. |
| `secrets.reseal done`, `secrets.reseal left secrets`, `secrets.reseal failed` | The result of a secret key rotation. See [Rotate the secret key](secret-key.md). |
| `files.sweep failed`, `audit.sweep failed`, `retention.sweep failed`, `people.purge failed`, `spending.upgradeNotices failed` | A background job failed. The sweeps run again within the hour, the purge the next day, and the upgrade notices at the next start. |

## Send telemetry over OTLP

Telemetry is off until you name an endpoint. Set `OTEL_EXPORTER_OTLP_ENDPOINT` in `.env` to an
OTLP/HTTP address (`http://collector:4318`) and run `docker compose up -d`. The app then sends:

- **Traces.** Each scheduler tick and each Job is its own trace. Spans carry ids, names, counts and
  kinds.
- **Metrics.** Counters and durations with a few labels, sent every 60 seconds.
- **Logs.** The records above.

Add `OTEL_EXPORTER_OTLP_HEADERS` for a backend that needs a key, and `OTEL_SERVICE_NAME` to rename
the service (`dispand` by default). Variables for one signal, for delays and for turning the SDK
off are in [Environment variables](configuration.md#telemetry-variables).

Health checks, runner pairing, the runner socket and OAuth callbacks produce no trace. A
PGlite install has no database spans. Metrics carry no workspace, trigger or runner by design: an
alert says that something is wrong, and the **System** page of each workspace says where.

### Metrics

Names as the app exports them. In Prometheus, dots become underscores, a counter ends in `_total`
and a duration in `_milliseconds` (`dispand.model.calls` is `dispand_model_calls_total`).

| Metric | What it counts |
| --- | --- |
| `dispand.scheduler.ticks`, `dispand.scheduler.fires`, `dispand.scheduler.lag` | Scheduler passes, what they fired and how late they ran. |
| `dispand.runs.created`, `dispand.runs.finished`, `dispand.run.duration` | Jobs, by source, and by trigger or status. |
| `dispand.polls`, `dispand.poll.duration` | Polls of poll triggers, by kind of tool and result. |
| `dispand.questions.opened`, `dispand.questions.answered` | Questions. |
| `dispand.questions.together` | Approvals answered several in one go, by decision and what came of each. |
| `dispand.push.sent` | Browser push notifications, by result. |
| `dispand.rpc.duration` | API calls, by method and result. |
| `dispand.runner.connections`, `dispand.runner.disconnects` | Runner connections by result (`accepted`, `outdated`...), and disconnects. |
| `dispand.model.calls`, `dispand.model.duration`, `dispand.model.tokens` | Cloud model calls by kind of harness and result, their duration, and tokens by direction. |
| `dispand.api.calls` | Calls to the read API by group, and whether they were let in, unauthorized, forbidden or past the limit. |
| `dispand.audit.rows`, `dispand.audit.swept`, `dispand.retention.removed`, `dispand.people.purged` | Audit rows written and swept, content removed by retention, people deleted for good. |
| `dispand.secrets.reseals` | Secrets sealed again at start. |

The app exports more, for spending, memory, plugins, tools and setup. The dashboard and the alerts
of the example stack use metrics from this table.

## Link Audit to your tracing tool

Each **Audit** row that has a trace shows **Trace** and its id. Set `DISPAND_TRACE_URL` to the
address of a trace in your tracing tool, with `{traceId}` where the id goes
(`https://traces.example.com/trace/{traceId}`), and the id becomes a link. Unset, the id has a copy
button beside it. See [Audit](../workspace/audit.md).

## Example stack

The `deploy/otel` folder of the repository is a small stack that receives telemetry, added to the
reference Compose project:

| Part | What it does |
| --- | --- |
| OpenTelemetry Collector (contrib) | Receives OTLP/HTTP on port 4318. Hands metrics to Prometheus, traces to Tempo, and logs to its own output. |
| Prometheus | Scrapes the collector, keeps 30 days of metrics, and evaluates the alerts. |
| Grafana Tempo | Keeps 14 days of traces. |
| Grafana | Shows the Dispand dashboard. Prometheus and Tempo publish no port: Grafana is the one page. |

Run it:

1. From the `deploy` folder, add a Grafana password and the files of the project to `.env`, your
   `compose.override.yaml` included:

   ```sh
   echo "DISPAND_GRAFANA_PASSWORD=$(openssl rand -base64 24)" >> .env
   echo "COMPOSE_FILE=compose.yaml:compose.override.yaml:otel/compose.yaml" >> .env
   ```

   Every `docker compose` command run from this folder then covers the stack too, so an upgrade
   keeps it, and `docker compose down -v` deletes its data as well.

2. Start it. This also points the app at the collector:

   ```sh
   docker compose up -d
   ```

3. Reach Grafana over an SSH tunnel, because it listens on the host's loopback only (`127.0.0.1:3001`;
   Docker Engine 28 or later keeps it there, an earlier one lets the host's network reach its
   sign-in page too, and so can one before 28.3.3 after a firewalld reload):

   ```sh
   ssh -L 3001:localhost:3001 dispand.example.com
   ```

   Open `http://localhost:3001` and sign in as `admin` with the password you set.

In Grafana:

- **Dashboards** > **Dispand** is the dashboard.
- **Alerting** > **Alert rules** shows the alerts below and their state. Prometheus sends them
  nowhere until you add your Alertmanager to `prometheus.yml`.
- **Explore**, with the Tempo data source, shows traces. Paste a trace id that **Audit** shows to
  open it.

To use a backend of your own, set `OTEL_EXPORTER_OTLP_ENDPOINT` to it instead and take the files
you need from the folder. The alerts and the dashboard use Prometheus's usual names, as above.

The stack leaves out a log store: logs stay in the collector's output, as they do in the app's. Add
one (Loki, for example) to `collector.yaml` to keep them.

### Alerts

| Alert | When | What to do |
| --- | --- | --- |
| `DispandSchedulerStale` | No scheduler tick for 10 minutes, still true 5 minutes later. | Schedules and polls aren't running. Read the app's logs and `/api/health`. |
| `DispandRunnerOffline` | Fewer runners are connected than at some point in the last hour, for 10 minutes. | The **System** page shows which runner is offline. The alert clears an hour after the drop, and also fires when a runner is removed on purpose. |
| `DispandRunnerOutdated` | A runner too old for the server's protocol tried to connect in the last 15 minutes. | Update it on its machine. The **System** page shows which one; the account menu, then **Harnesses**, then the **Runners** tab, shows the command. See [Update a runner](../runners/update.md). |
| `DispandPollFailing` | More than half the polls of a kind of tool failed in the last hour. | The **System** page lists the poll triggers whose latest poll failed, with the error. |
| `DispandModelErrors` | More than a fifth of a kind of provider's model calls failed in the last hour, out of at least 10. | Check the harness's key and the provider's status. Each retry counts as a call, and a call a person stopped counts as an error. |

### Traces to start from

| Span | What it is |
| --- | --- |
| `scheduler.tick` | One pass of the scheduler, with a `scheduler.fire` for each schedule or trigger it fired. |
| `scheduler.poll` | One poll of a poll trigger, and how it ended. |
| `engine.job` | A Job. Every later span of the Job is its child, from its trigger to its tool calls. |
| `model.turn` | A cloud session's model call: how it ended, and its tokens. |
| `tool.call` | A call of a tool's action. |
| `runner.message` | A message from a runner, and the work it started. |
