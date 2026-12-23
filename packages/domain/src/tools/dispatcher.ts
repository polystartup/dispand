import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

// Node's own `fetch` uses the dispatcher set here, so every outgoing call of the process (tools, OAuth
// discovery and tokens, polls, pushes, model and sign-in calls) runs on this package's undici, whatever
// Node bundles. Node 26 before 26.15 bundles undici 8.12, whose HTTP/2 client can leave a released stream
// without an error listener: closing an idle connection then ends the process
// (https://github.com/nodejs/undici/issues/5936, fixed in undici 8.13).
// Node's own proxy support, when it is on, stays on.
const proxied =
  process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy") || (process.env.NODE_OPTIONS ?? "").includes("--use-env-proxy");
setGlobalDispatcher(proxied ? new EnvHttpProxyAgent() : new Agent());
