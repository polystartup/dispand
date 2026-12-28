import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { gitConfigEnv, gitRoute, MAX_GIT_PUSH, MAX_GIT_REQUEST } from "./git-route.ts";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });

/** Git as a worker runs it, with `env` added: no prompt, no credential helper, no config of this machine's. */
const gitAsync = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => {
    const child = spawn("git", ["-c", "credential.helper=", ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...env },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};

const one = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

/** A stand-in for the server's gateway: `/git/job/<host>/…` served by `git http-backend` from `root/<host>`, keeping what each request carried. */
async function server(root: string) {
  const seen: { path: string; authorization: string; cookie: string; length: string }[] = [];
  const url = await listen(
    createServer((req, res) => {
      const at = new URL(req.url!, "http://server");
      seen.push({
        path: `${at.pathname}${at.search}`,
        authorization: one(req, "authorization"),
        cookie: one(req, "cookie"),
        length: one(req, "content-length"),
      });
      // As the app does (`refuseLargeBodies`): a body without its length is refused.
      if (req.method === "POST" && !req.headers["content-length"]) return void res.writeHead(411).end();
      if (at.pathname === "/git/job/github.com/acme/moved.git/info/refs") return void res.writeHead(302, { location: "https://elsewhere.example/" }).end();
      const m = /^\/git\/job\/(.+)$/.exec(at.pathname);
      if (!m) return void res.writeHead(404).end();
      const cgi = spawn("git", ["http-backend"], {
        env: {
          PATH: process.env.PATH ?? "",
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: `/${m[1]}`,
          QUERY_STRING: at.search.slice(1),
          REQUEST_METHOD: req.method ?? "GET",
          CONTENT_TYPE: one(req, "content-type"),
          GIT_PROTOCOL: one(req, "git-protocol"),
          HTTP_CONTENT_ENCODING: one(req, "content-encoding"),
          REMOTE_ADDR: "127.0.0.1",
        },
      });
      // It may stop reading early (a body that isn't git's): what is left goes nowhere.
      cgi.stdin.on("error", () => undefined);
      req.pipe(cgi.stdin);
      let head = Buffer.alloc(0);
      let started = false;
      cgi.stdout.on("data", (chunk: Buffer) => {
        if (started) return void res.write(chunk);
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        started = true;
        let status = 200;
        for (const line of head.subarray(0, end).toString().split("\r\n")) {
          const [name, ...rest] = line.split(":");
          if (name!.toLowerCase() === "status") status = Number(rest.join(":").trim().split(" ")[0]);
          else res.setHeader(name!, rest.join(":").trim());
        }
        res.writeHead(status);
        res.write(head.subarray(end + 4));
      });
      cgi.stdout.on("end", () => res.end());
    }),
  );
  return { url, seen };
}

/** The supervisor's listener for one worker: the Git route first, then whatever else it serves (here, nothing: 418). */
async function supervisor(o: Parameters<typeof gitRoute>[0]) {
  const route = gitRoute(o);
  return listen(createServer((req, res) => void (route(req, res) || res.writeHead(418).end())));
}

async function setup(token: string | null = "dj_job") {
  const work = mkdtempSync(join(tmpdir(), "git-route-"));
  git(work, "init", "-q", "src");
  writeFileSync(join(work, "src", "README.md"), "hello from acme\n");
  git(join(work, "src"), "add", ".");
  git(join(work, "src"), "commit", "-qm", "first");
  git(work, "clone", "-q", "--bare", "src", join(work, "hosts", "github.com", "acme", "api.git"));
  // As GitHub does: a partial clone's filter is served.
  git(join(work, "hosts", "github.com", "acme", "api.git"), "config", "uploadpack.allowFilter", "true");
  const s = await server(join(work, "hosts"));
  const origin = await supervisor({ server: s.url, token: () => token ?? undefined });
  return { work, s, origin, env: gitConfigEnv(origin) };
}

test("a worker's git clones a GitHub URL through the supervisor, which adds the Job's token for its server and nothing else", async () => {
  const { work, s, origin, env } = await setup();
  // The plain command `checkout_repository` answers, and the other spellings of the same repository.
  for (const [i, url] of [
    "https://github.com/acme/api.git",
    "https://github.com/acme/api",
    "git@github.com:acme/api.git",
    "ssh://git@github.com/acme/api.git",
  ].entries()) {
    const cloned = await gitAsync(work, env, "clone", "-q", "--filter=blob:none", url, `c${i}`);
    expect(cloned.out).toBe("");
    expect(readFileSync(join(work, `c${i}`, "README.md"), "utf8")).toBe("hello from acme\n");
  }
  expect(new Set(s.seen.map((r) => r.authorization))).toEqual(new Set(["Bearer dj_job"]));
  expect(s.seen.every((r) => r.path.startsWith("/git/job/github.com/acme/api"))).toBe(true);
  // What the worker sends of its own stays behind.
  await local(`${origin}/git/github.com/acme/api.git/info/refs?service=git-upload-pack`, { headers: { cookie: "a=b", authorization: "Bearer mine" } });
  expect(s.seen.at(-1)).toMatchObject({ authorization: "Bearer dj_job", cookie: "" });
});

test("only git's smart HTTP goes through, never a redirect, and nothing without a Job's token", async () => {
  const { s, origin } = await setup();
  const before = s.seen.length;
  for (const path of [
    "/git/github.com/acme/api.git/HEAD",
    "/git/github.com/acme/api.git/info/refs",
    "/git/github.com/acme/api.git/info/refs?service=other",
    "/git/github.com/acme/../api.git/info/refs?service=git-upload-pack",
    "/git/github.com/ac%2Fme/api.git/info/refs?service=git-upload-pack",
    "/git/Github.com/acme/api.git/info/refs?service=git-upload-pack",
    "/git/gitlab.com/acme/api.git/info/refs?service=git-upload-pack",
  ])
    expect((await local(`${origin}${path}`)).status, path).toBe(404);
  // Sent as written, which fetch wouldn't: `..` would resolve to another of the server's paths, with the Job's token.
  for (const path of [
    "/git/github.com/../../info/refs?service=git-upload-pack",
    "/git/github.com/.git/x/info/refs?service=git-upload-pack",
    "/git/github.com/acme/../info/refs?service=git-upload-pack",
    "/git/github.com/acme/./info/refs?service=git-upload-pack",
  ])
    expect(await rawStatus(origin, path), path).toBe(404);
  // A negotiation is a POST, a discovery a GET.
  expect((await local(`${origin}/git/github.com/acme/api.git/git-upload-pack`)).status).toBe(404);
  expect(s.seen.length).toBe(before);
  // A name may start with `.`, as an organization's `.github` does.
  await local(`${origin}/git/github.com/acme/.github.git/info/refs?service=git-upload-pack`);
  expect(s.seen.at(-1)!.path).toMatch(/^\/git\/job\/github\.com\/acme\/\.github\.git\/info\/refs/);
  // Not under /git/: the listener's other routes.
  expect((await local(`${origin}/anthropic/v1/messages`)).status).toBe(418);
  expect((await local(`${origin}/git/github.com/acme/moved.git/info/refs?service=git-upload-pack`)).status).toBe(502);
  // A negotiation sent in chunks, as git sends a long one, reaches the server with its length.
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("00"));
      c.enqueue(new TextEncoder().encode("00"));
      c.close();
    },
  });
  await local(`${origin}/git/github.com/acme/api.git/git-upload-pack`, { method: "POST", body: stream, duplex: "half" });
  expect(s.seen.at(-1)).toMatchObject({ path: "/git/job/github.com/acme/api.git/git-upload-pack", length: "4" });
  // Past the gateway's limit, refused before anything is sent.
  const sent = s.seen.length;
  const big = await local(`${origin}/git/github.com/acme/api.git/git-upload-pack`, { method: "POST", body: Buffer.alloc(MAX_GIT_REQUEST + 1) });
  expect(big.status).toBe(413);
  expect(s.seen.length).toBe(sent);
  // A push, larger than a negotiation may be, is streamed on with its length; past a push's most, refused likewise.
  const pushed = await local(`${origin}/git/github.com/acme/api.git/git-receive-pack`, { method: "POST", body: Buffer.alloc(MAX_GIT_REQUEST + 1) });
  expect(pushed.status).not.toBe(413);
  expect(s.seen.at(-1)).toMatchObject({ path: "/git/job/github.com/acme/api.git/git-receive-pack", length: String(MAX_GIT_REQUEST + 1) });
  const huge = await local(`${origin}/git/github.com/acme/api.git/git-receive-pack`, { method: "POST", body: Buffer.alloc(MAX_GIT_PUSH + 1) });
  expect(huge.status).toBe(413);

  const none = await setup(null);
  expect((await local(`${none.origin}/git/github.com/acme/api.git/info/refs?service=git-upload-pack`)).status).toBe(404);
  expect(none.s.seen).toEqual([]);
});

test("the config rewrites each spelling of a host's URLs to the route, and no other host's", () => {
  const env = gitConfigEnv("http://198.51.100.2:3128");
  // Every name survives a Codex shell, which drops those with KEY, SECRET or TOKEN in them.
  expect(Object.keys(env)).toEqual(["GIT_CONFIG_PARAMETERS"]);
  const work = mkdtempSync(join(tmpdir(), "git-config-"));
  const rewritten = (url: string, ...before: string[]) =>
    spawnSync("git", [...before, "ls-remote", "--get-url", url], {
      cwd: work,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1", ...env },
    }).stdout.trim();
  expect(rewritten("git@github.com:acme/api.git")).toBe("http://198.51.100.2:3128/git/github.com/acme/api.git");
  expect(rewritten("https://gitlab.com/acme/api.git")).toBe("https://gitlab.com/acme/api.git");
  for (const url of ["https://github.com/acme/api.git", "ssh://git@github.com/acme/api.git"])
    expect(rewritten(url)).toBe("http://198.51.100.2:3128/git/github.com/acme/api.git");
  // The agent's own `git -c` joins them.
  expect(rewritten("https://github.com/acme/api.git", "-c", "core.quotePath=false")).toBe("http://198.51.100.2:3128/git/github.com/acme/api.git");
});

test("a worker's negotiations held at once are bounded together, then refused until one is done", async () => {
  const { origin } = await setup();
  const { hostname, port } = new URL(origin);
  // Two left open just under the limit each: what they hold is the supervisor's until they end.
  const open = [0, 1].map(() => {
    const req = request({ host: hostname, port, method: "POST", path: "/git/github.com/acme/api.git/git-upload-pack" });
    req.on("error", () => undefined);
    req.write(Buffer.alloc(MAX_GIT_REQUEST - 1024));
    return req;
  });
  await new Promise((r) => setTimeout(r, 500));
  // In chunks, as git sends a long one: what the supervisor holds (one with its length streams on, holding nothing).
  const chunked = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(4096));
        c.close();
      },
    });
  const third = await local(`${origin}/git/github.com/acme/api.git/git-upload-pack`, { method: "POST", body: chunked(), duplex: "half" });
  expect(third.status).toBe(503);
  for (const req of open) req.destroy();
  await new Promise((r) => setTimeout(r, 200));
  const after = await local(`${origin}/git/github.com/acme/api.git/git-upload-pack`, { method: "POST", body: chunked(), duplex: "half" });
  expect(after.status).not.toBe(503);
});

/** The status of a GET of `path` as written, unresolved. */
function rawStatus(origin: string, path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin);
    request({ hostname, port, path }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on("error", reject)
      .end();
  });
}

/** A request to the test's own servers on the loopback (a Semgrep SSRF false positive). */
function local(url: string, init?: RequestInit) {
  // nosemgrep
  return fetch(url, init);
}
