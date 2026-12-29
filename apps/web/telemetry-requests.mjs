import process from "node:process";
import { URL } from "node:url";

// Which requests the HTTP instrumentation leaves out (`telemetry-preload.mjs`). Kept apart so a
// test can read it without starting the instrumentation.

/**
 * Paths whose requests make no span: a credential in their URL (a reset link's token, an identity provider's code) or body (a
 * runner's pairing secret, polled every 2 s) or path (a webhook's secret: its own span names the route), a pairing
 * code in the approval page's link, the key a webhook's sender chose, on the read API (its own span names the call), a host's authorization request and the handle that names it (`/connect`), an
 * upgrade that may never end, a Job's Git fetch (the repository is in its path), or noise.
 */
const IGNORED = [
  /^\/api\/auth\/reset-password\//,
  /^\/api\/auth\/callback\//,
  /^\/runner\/pair(-collect)?(\/|$)/,
  /^\/hooks\//,
  /^\/api\/v1\/triggers\//,
  /^\/pair$/,
  /^\/runner\/ws(\/|$)/,
  /^\/oauth\/callback(\/|$)/,
  /^\/connect(\/|$)/,
  /^\/git\/job\//,
  /^\/api\/health$/,
  /^\/@/,
  /^\/node_modules\//,
  /^\/__vite/,
];

/** Whether an incoming request (`url`: its path and query) is left out. */
export function ignoredIncoming(url) {
  let path = String(url ?? "").split("?", 1)[0];
  // The router decodes and folds case before matching, so `/%68ooks/` and `/HOOKS/` reach a hook too.
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape: the router answers 400, so the raw path is matched.
  }
  path = path.toLowerCase().replace(/\/{2,}/g, "/");
  return IGNORED.some((re) => re.test(path));
}

/** Whether an outgoing fetch is left out: the Git gateway's to a host (`git/gateway.ts`), whose path names a private repository. */
export function ignoredFetch(path) {
  return /\.git\/(info\/refs|git-upload-pack|git-receive-pack)(\?|$)/.test(String(path ?? ""));
}

/**
 * Whether an outgoing request is left out: telemetry's own exports to the collector (the
 * endpoints `OTEL_EXPORTER_OTLP_*` name), so sending spans makes no spans.
 */
export function ignoredOutgoing(host, port, env = process.env) {
  const endpoints = [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
  ]
    .map((name) => URL.parse(env[name] ?? ""))
    .filter((u) => u !== null);
  return endpoints.some((u) => u.hostname === host && String(u.port || (u.protocol === "https:" ? 443 : 80)) === String(port ?? ""));
}
