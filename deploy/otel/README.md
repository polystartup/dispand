# Telemetry example

A small stack that receives Dispand's traces, metrics and logs over OTLP/HTTP, added to the
reference Compose project (run it with `docker compose -f compose.yaml -f otel/compose.yaml up -d`
from `deploy/`). How to run it, its alerts and traces: see
[Telemetry and health](../../docs/user/self-hosting/telemetry.md#example-stack).

| File | What it is |
| --- | --- |
| `compose.yaml` | The services below, and the app's endpoint set to the collector. |
| `collector.yaml` | The OpenTelemetry Collector: metrics to Prometheus, traces to Tempo, logs to its own output. |
| `prometheus.yml`, `alerts.yml` | Prometheus scrapes the collector and evaluates the alerts. |
| `tempo.yaml` | Grafana Tempo keeps the traces. |
| `grafana/` | Grafana with Prometheus and Tempo as data sources, and the Dispand dashboard. |

Every metric and its labels are listed in `packages/domain/src/telemetry/metrics.ts`.
