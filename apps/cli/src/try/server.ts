// The server of `npx dispand try`, bundled on its own (`dist/try/server/server.mjs`, see `build.ts`) and
// loaded only by that command: the app as the production build serves it, with the demo shell's notice,
// on a PGlite database in memory, its scripted model and runner, and a one-time sign-in link. None of
// this is in the app's own bundle, and no setting of an install turns it on.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { migrateDb, openDb } from "@dispand/domain";
import { startFakeModel } from "@dispand/fakes/model";
import { buildApp, serve, startApp, type ServerConfig } from "@dispand/web";
import { Api, playRunner, replyAs, seed } from "./demo.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** A port nobody listens on, on 127.0.0.1: the app's address must be known before it is built. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
      .once("error", reject)
      .listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
  });
}

/** A path that signs the browser in once, as the demo's owner: a random token, compared in constant time. */
function signInLink() {
  const token = randomBytes(32).toString("base64url");
  const path = `/try/${token}`;
  let cookies: string[] | undefined;
  const middleware = (request: Request, next: () => Response | Promise<Response>) => {
    const asked = Buffer.from(URL.parse(request.url)?.pathname ?? "");
    if (!cookies || asked.length !== Buffer.byteLength(path) || !timingSafeEqual(asked, Buffer.from(path))) return next();
    const headers = new Headers({ location: "/", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    // Used once: a copy of the link (in the history, in the terminal) signs nobody in afterwards.
    cookies = undefined;
    return new Response(null, { status: 303, headers });
  };
  return { path, middleware, grant: (set: string[]) => void (cookies = set) };
}

/**
 * Starts the demo in `dir` (the attachment files; the database is in memory) and returns its
 * address and the one-time sign-in link. The process's SIGINT and SIGTERM stop it (`serve`).
 */
export async function start(dir: string): Promise<{ url: string; signIn: string }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const config: ServerConfig = {
    mode: "production",
    databaseUrl: "pglite://memory",
    baseURL: url,
    secret: randomBytes(32).toString("base64url"),
    setupCode: randomBytes(24).toString("base64url"),
    rateLimit: false,
    secretKey: randomBytes(32),
    port,
    host: "127.0.0.1",
    filesDir: `${dir}/files`,
    gitFileUrls: false,
    skillsDirectory: null,
    mailSmtp: true,
    providedClients: {},
  };
  // Migrated when it was built (`snapshot`): opening it skips most of the migrations' time.
  const db = await openDb(config.databaseUrl, { pgliteData: new Blob([readFileSync(here("./db.tar.gz"))]) });
  await migrateDb(db, here("../drizzle"));
  const app = await buildApp(db, config);
  await startApp(app);
  const link = signInLink();
  await serve(app, config, { middleware: [link.middleware] });

  const model = await startFakeModel("scripted-model", (messages) => replyAs(messages));
  const api = new Api(url);
  const demo = await seed(api, config.setupCode, model.baseUrl);
  link.grant(api.setCookies);
  // Its requests fail once the server stops (Ctrl-C): nothing is left to play then.
  playRunner(api, demo).catch(() => {});
  return { url, signIn: `${url}${link.path}` };
}

/** At build time: the database with every migration applied, as `start` opens it. */
export async function snapshot(): Promise<Buffer> {
  const db = await openDb("pglite://memory");
  await migrateDb(db, here("../drizzle"));
  const client = (db as unknown as { $client: unknown }).$client as { dumpDataDir(compression: "gzip"): Promise<Blob>; close(): Promise<void> };
  const dump = Buffer.from(await (await client.dumpDataDir("gzip")).arrayBuffer());
  await client.close();
  return dump;
}
