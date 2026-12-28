import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Db } from "@dispand/domain";
import { upgradeRunner } from "@dispand/domain/upgrade";
import { MAX_RESULT_BODY_BYTES } from "@dispand/runner-protocol";
import { createServerEntry, createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";
import { serve as listen, type Server, type ServerMiddleware } from "srvx";

// For the production entry, which reads its settings through the bundle like the rest of the server.
export { loadServerConfig } from "./server/config.ts";
import { clientFiles } from "./server/client-files.ts";
import { withPageSecurity } from "./server/page-security.ts";
import type { App, BuildOptions } from "./server/app.ts";
import type { ServerConfig } from "./server/config.ts";

export type { App, BuildOptions, ServerConfig };

/**
 * Every upgrade comes here (see `serve`). The hub comes from
 * `getApp()`, so it is the one the routes use; `app.ts` is imported lazily, like the routes do,
 * because it finds the migrations relative to its own chunk in `dist/server/assets`.
 */
function handleRunnerUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  upgradeRunner(req, socket, head, async () => (await (await import("./server/app.ts")).getApp()).hub);
}

async function closeRunnerHub(): Promise<void> {
  await (await import("./server/app.ts")).closeHub();
}

/**
 * For another entry with its own database and startup (`server/app.ts`): it starts telemetry
 * (`startTelemetry`) before opening its database, builds the app around that open, migrated
 * database, starts it (or runs its own steps), and supplies it with `setApp` before taking requests.
 */
export async function buildApp(db: Db, config: ServerConfig, options?: BuildOptions): Promise<App> {
  return (await import("./server/app.ts")).buildApp(db, config, options);
}

export async function startApp(app: App): Promise<void> {
  await (await import("./server/app.ts")).startApp(app);
}

export async function setApp(app: App | Promise<App>): Promise<void> {
  (await import("./server/app.ts")).setApp(app);
}

/** Called on shutdown (see `serve`), after the runners' connections: the database. */
export async function closeApp(): Promise<void> {
  await (await import("./server/app.ts")).closeApp();
}

// No request needs more than 1 MiB but an upload (`files.upload`, `files.hold` and `rows.import`, 10 MiB of file plus multipart
// overhead; `skills.create` and `skills.update`, 8 MiB of files in base64; a file a runner hands back, `/runner/files/<id>`) and a runner tool's
// result (`/mcp/job/files`, up to 20 files of 10 MiB in base64, kept or refused whole): the API
// and auth take small JSON bodies. A body announced larger than its path's cap
// gets a 413 at once, and one without a length (chunked) a 411, so no body runs past its cap;
// browsers and the runner always send the length. `/runner/pair` reads at most 1 KiB itself.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 11 * 1024 * 1024;
// `/mcp`'s largest legal call (the domain's `connector/mcp.ts`, where the SDK caps it again): kept here, as this entry loads no domain code.
const MAX_CONNECTOR_BODY_BYTES = 1.25 * 1024 * 1024;
const UPLOAD_PATHS = new Set([
  "/api/rpc/files/upload",
  "/api/rpc/files/hold",
  "/api/rpc/rows/import",
  "/api/rpc/rows/importNew",
  "/api/rpc/skills/create",
  "/api/rpc/skills/update",
]);
const capOf = (request: Request) => {
  const path = URL.parse(request.url)?.pathname ?? "";
  if (path === "/mcp" || path === "/mcp/") return MAX_CONNECTOR_BODY_BYTES;
  if (path === "/mcp/job/files") return MAX_RESULT_BODY_BYTES;
  return UPLOAD_PATHS.has(path) || path.startsWith("/runner/files/") ? MAX_UPLOAD_BODY_BYTES : MAX_REQUEST_BODY_BYTES;
};
const refuseLargeBodies = (request: Request, next: () => Response | Promise<Response>) => {
  if (request.headers.has("transfer-encoding") && !request.headers.has("content-length")) return new Response(null, { status: 411 });
  return Number(request.headers.get("content-length") ?? 0) > capOf(request) ? new Response(null, { status: 413 }) : next();
};

// Longer than a reverse proxy keeps an idle connection to the app (Caddy 2 min, Traefik 90 s, nginx 60 s). Node's own 5 s
// closes one the proxy may be sending a request on, which then fails with a 502.
const IDLE_CONNECTION_MS = 150_000;

/**
 * A rejection nobody listened for is logged, and the process goes on: by Node's default it would exit, so one workspace's
 * failed work in the background would end every other's. Each such work handles its own failure; this is for one that was missed.
 */
function keepServing(): void {
  process.on("unhandledRejection", (reason) => {
    // It never rejects itself: it would be called for that again, without end.
    import("@dispand/domain").then((domain) => domain.logError("unhandled rejection", reason)).catch(() => console.error("unhandled rejection"));
  });
}

/**
 * Listens on `config.port` and `config.host`: the built client files, the app's routes and the
 * runner hub's WebSocket upgrade on `/runner/ws`, with per-path body caps. `app` is the entry's own
 * (built and started, see `buildApp`), supplied with `setApp`; without one, the server opens,
 * migrates and starts its own right after listening (`startOwnApp`), and exits with code 1 when
 * another process runs the engine on its database. On SIGINT or SIGTERM it closes the runners'
 * sockets, the server, then the app, and exits. `middleware`, from another entry, runs after the body caps and
 * before the client files and the routes.
 */
export async function serve(
  app: App | Promise<App> | undefined,
  config: ServerConfig,
  { middleware = [] }: { middleware?: ServerMiddleware[] } = {},
): Promise<Server> {
  keepServing();
  // A failed start fails here, before listening.
  if (app) await setApp(await app);
  const server = listen({
    port: config.port,
    hostname: config.host,
    maxRequestBodySize: MAX_RESULT_BODY_BYTES,
    // Stopped below, together with the runner sockets and the database.
    gracefulShutdown: false,
    node: { keepAliveTimeout: IDLE_CONNECTION_MS },
    // The client files are next to this bundle's directory (`dist/server` and `dist/client`).
    middleware: [refuseLargeBodies, ...middleware, ...clientFiles(fileURLToPath(new URL("../client", import.meta.url)))],
    fetch: entry.fetch,
  });
  await server.ready();

  // Every upgrade goes to the hub's guarded entry, which refuses what isn't `/runner/ws`.
  server.node?.server?.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => handleRunnerUpgrade(req, socket, head));

  // Open runner WebSockets and the database's connections (a pool's idle sockets, PGlite's timer)
  // would keep the process alive after the server stops: close them too, runner sockets first.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void (async () => {
        // Upgraded WebSockets are not closed by the HTTP server: close the runners' first.
        await closeRunnerHub();
        // Requests in progress get up to 5 s to finish; then the rest (long-lived streams) are cut.
        const closed = server.close();
        const drained = await Promise.race([closed.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000))]);
        if (!drained) {
          const http = server.node?.server;
          if (http && "closeAllConnections" in http) http.closeAllConnections();
          await closed;
        }
        await closeApp();
        process.exit(0);
      })();
    });
  }
  // Its own app starts now, not at the first request. When another process holds the database
  // (`startOwnApp`), it ends the process at once, for its supervisor to start it again: a graceful
  // stop would wait for work this engine goes on with meanwhile.
  if (!app)
    void import("./server/app.ts")
      .then((own) => own.startOwnApp(() => process.exit(1)))
      .catch((error: unknown) => {
        // Its code didn't load, whatever is tried again: nothing would ever be served. No request was taken, so none is in its words.
        console.error(error);
        process.exit(1);
      });
  return server;
}

// Start's handler itself, not its default entry: that one is already wrapped in `createServerEntry`, whose catch
// prints an unexpected error whole before any catch around it runs.
const startHandler = createStartHandler(defaultStreamHandler);

/** An HTTP status an error carries (Start answers with it and prints nothing), as Start reads it. */
const httpStatus = (error: unknown): boolean =>
  [error, (error as { cause?: unknown } | null)?.cause].some((e) => {
    const status = Number((e as { status?: unknown; statusCode?: unknown } | null)?.status ?? (e as { statusCode?: unknown } | null)?.statusCode);
    return status >= 400 && status <= 599;
  });

const entry = createServerEntry({
  fetch: async (...args) => {
    try {
      return withPageSecurity(await startHandler(...args));
    } catch (error) {
      // Start would print an unexpected error whole (its message, cause and stack): a failed query's holds its
      // parameters (session tokens, e-mails, password hashes). Logged here without them, and answered 500.
      if (error instanceof Response || httpStatus(error) || error === null || typeof error !== "object") throw error;
      (await import("@dispand/domain")).logError("request failed", error);
      return withPageSecurity(new Response(null, { status: 500, statusText: "Internal Server Error" }));
    }
  },
});
export default entry;
