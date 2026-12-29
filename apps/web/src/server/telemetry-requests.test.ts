import { expect, test } from "vitest";
import { ignoredFetch, ignoredIncoming, ignoredOutgoing } from "../../telemetry-requests.mjs";

test("a password reset link, pairing, the runner socket, a delivery's key on the read API, OAuth callbacks, a host's authorization request, health and the dev server's own files make no span", () => {
  for (const url of [
    "/api/auth/reset-password/tok_123?callbackURL=/reset",
    "/api/auth/callback/oidc?code=x&state=y",
    "/runner/pair",
    "/runner/pair?code=x",
    "/runner/pair-collect",
    "/hooks/Jq3bWm0x5wqfQhY1yXnP2rT8kLz4vA6sE9dG7cB0uIo",
    "/api/v1/triggers/trg_1/deliveries/order-42",
    // A base address ending in `/`: redirected, after a first request that holds the key too.
    "//api/v1/triggers/trg_1/deliveries/order-42",
    "/api//v1/triggers/trg_1/deliveries/order-42",
    "//hooks/x",
    // Spellings the router accepts too: percent-encoded, other case.
    "/%68ooks/x",
    "/HOOKS/x",
    "/api/%76%31/triggers/trg_1/deliveries/order-42",
    "/pair?code=ABCD-EFGH",
    "/runner/ws",
    "/oauth/callback?code=x&state=y",
    "/connect/authorize?client_id=x&state=y",
    "/connect/AAAAAAAAAAAAAAAAAAAAAA",
    "/connect/request/AAAAAAAAAAAAAAAAAAAAAA",
    "/api/health",
    "/git/job/github.com/acme/private.git/info/refs?service=git-upload-pack",
    "/@vite/client",
    "/node_modules/.vite/x.js",
  ]) {
    expect(ignoredIncoming(url)).toBe(true);
  }
  for (const url of [
    "/",
    "/inbox",
    "/pairs",
    "/api/rpc/rows/get",
    "/api/v1/tables",
    "/runner/install.sh",
    "/files/att_1",
    "/api/healthz",
    "/connected",
    "/%E0%A4%A",
  ]) {
    expect(ignoredIncoming(url)).toBe(false);
  }
});

test("telemetry's own exports to the collector make no span; other calls out do", () => {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example.com/v1/traces" };
  expect(ignoredOutgoing("collector", 4318, env)).toBe(true);
  expect(ignoredOutgoing("traces.example.com", 443, env)).toBe(true);
  expect(ignoredOutgoing("collector", 4319, env)).toBe(false);
  expect(ignoredOutgoing("tools.example.com", 443, env)).toBe(false);
  expect(ignoredOutgoing("collector", 4318, {})).toBe(false);
});

test("the Git gateway's fetches from a host make no span: their path names the repository", () => {
  expect(ignoredFetch("/acme/private.git/info/refs?service=git-upload-pack")).toBe(true);
  expect(ignoredFetch("/acme/private.git/git-upload-pack")).toBe(true);
  expect(ignoredFetch("/mcp")).toBe(false);
});
