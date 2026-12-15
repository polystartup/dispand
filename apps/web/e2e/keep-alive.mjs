// Loaded into each app under test. Playwright's own requests (`page.request`) reuse an idle connection until the
// server closes it, 6 s after its last answer by default: a server busy at that moment then closes it on a request
// already sent, which fails ("socket hang up"). Here an idle connection outlives any pause of a test.
import { subscribe } from "node:diagnostics_channel";

subscribe("http.server.request.start", ({ server }) => {
  server.keepAliveTimeout = 300_000;
});
