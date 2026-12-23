import { Agent, setGlobalDispatcher } from "undici";

// Node's own `fetch` uses the dispatcher set here, so every outgoing call of the runner (the server,
// MCP tools, the subscription relay) runs on the bundled undici, whatever Node runs it. Node 26 before
// 26.15 bundles undici 8.12, whose HTTP/2 client can leave a released stream without an error listener:
// closing an idle connection then ends the process (https://github.com/nodejs/undici/issues/5936, fixed in undici 8.13).
setGlobalDispatcher(new Agent());
