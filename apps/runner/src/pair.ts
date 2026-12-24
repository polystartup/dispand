import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { arch, hostname, platform, release } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { DEFAULT_KEEP_RUNS_DAYS } from "./cleanup.ts";
import { configDir, loadConfig, preparePairing, type RunnerConfig, serverUrl } from "./config.ts";
import { writeDurable } from "./durable.ts";

/** The runner image the server named at pairing, in the config dir. */
export const SERVER_IMAGE = "image";
/** The enrollment challenge an approval carried, kept until Dispand answers it. */
export const ENROLLMENT_CHALLENGE = "enrollment-challenge";

/** Why pairing stopped, said to the operator. */
export class PairStop extends Error {}
const raise = (message: string): never => {
  throw new PairStop(message);
};

/**
 * `pair`: asks the server to pair this machine, holding a secret it never shows, and says the link
 * where a manager approves it; then waits, collecting with the secret, until it is approved (the
 * token is written), refused or expired. Stops with what to tell the operator: `o.stop`, else throws `PairStop`.
 */
export async function pairCommand(
  args: string[],
  o: { usage: string; ownImage: () => Promise<string | undefined>; log: (line: string) => void; every?: number; stop?: (message: string) => never },
): Promise<void> {
  const stop: (message: string) => never = o.stop ?? raise;
  const { values } = parseArgs({
    args,
    options: { config: { type: "string" }, server: { type: "string" }, root: { type: "string", multiple: true } },
  });
  if (!values.server || !values.root?.length) stop(o.usage);
  const dir = values.config ? resolve(values.config) : configDir();
  let server: string;
  let pairing: ReturnType<typeof preparePairing>;
  try {
    server = serverUrl(values.server);
    // Every local check first: an approval is collected once, so nothing else may fail after it.
    // Cleanup is on for a new runner only: on a machine that has a config, its owner turns it on.
    const cleanup = existsSync(join(dir, "config.json")) ? {} : { keepRunsDays: DEFAULT_KEEP_RUNS_DAYS };
    pairing = preparePairing(dir, { server, roots: values.root.map((root) => resolve(root)), ...cleanup, ...keptConfig(dir) });
  } catch (err) {
    stop((err as Error).message);
  }
  const machine = {
    name: (process.env.DISPAND_MACHINE_NAME || hostname()).slice(0, 100),
    os: `${platform()} ${release()}`.slice(0, 100),
    arch: arch(),
    version: pkg.version,
  };
  await requestAndCollect({ server, dir, pairing, machine, ...o });
}

/** What a re-pair keeps of the machine's config: what its owner set by hand, so all but what pairing writes. */
export function keptConfig(dir: string): Omit<RunnerConfig, "server" | "roots" | "token" | "runnerId"> {
  try {
    const { server: _server, roots: _roots, token: _token, runnerId: _runnerId, ...kept } = loadConfig(join(dir, "config.json"));
    return kept;
  } catch {
    return { allowBypass: false }; // First pairing.
  }
}

type Paired = { runnerId: string; token: string; image: string; enrollmentChallenge?: string };

/**
 * Asks `server` to pair this machine, holding a secret it never shows, and says the link where a manager
 * approves it; then collects with the secret every `every` ms until it is approved (the token is
 * committed), refused or expired. Stops as `pairCommand` does, after `pairing.abort()`.
 */
export async function requestAndCollect(o: {
  server: string;
  dir: string;
  pairing: { commit(token: string, runnerId: string): void; abort(): void };
  machine: { name: string; os: string; arch: string; version: string };
  ownImage: () => Promise<string | undefined>;
  log: (line: string) => void;
  every?: number;
  stop?: (message: string) => never;
}): Promise<void> {
  const stop = (message: string): never => {
    o.pairing.abort();
    return (o.stop ?? raise)(message);
  };
  const secret = randomBytes(32).toString("base64url");
  const post = async (path: string, body: unknown) => {
    try {
      // the server is the Dispand address the operator gave `pair`, on this machine (a Semgrep SSRF false positive)
      // nosemgrep
      return await fetch(new URL(path, o.server), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return stop(`can't reach ${o.server}: ${(err as Error).message}`);
    }
  };
  const asked = await post("/runner/pair", { secret, machine: o.machine });
  if (asked.status === 426) stop("this Dispand is newer than this runner: update the runner image, then pair again");
  if (!asked.ok) stop(`pairing failed: HTTP ${asked.status}`);
  const { code } = (await asked.json()) as { code?: unknown };
  if (typeof code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return stop("pairing failed: the server sent no pairing code");
  // The code and link only find the request: showing them gives nobody the runner's token. The link is
  // built from the address the operator gave, never taken from the server's answer.
  o.log(
    `To pair this runner, open ${new URL(`/pair?code=${code}`, o.server).href}\nand approve it as a manager of the workspace. Check that it shows ${code}. The code expires in 10 minutes.\nWaiting for approval…`,
  );
  for (;;) {
    await new Promise((r) => setTimeout(r, o.every ?? 2000));
    const res = await post("/runner/pair-collect", { secret });
    if (res.status === 202) continue;
    if (res.status === 403) stop("the pairing was refused in Dispand");
    if (res.status === 401) stop("the pairing request expired: run the pair command again");
    if (!res.ok) stop(`pairing failed: HTTP ${res.status}`);
    const paired = (await res.json()) as Paired;
    o.pairing.commit(paired.token, paired.runnerId);
    o.log(`Paired as runner ${paired.runnerId}. Config: ${join(o.dir, "config.json")}`); // NOSONAR: `commit` refused any id but [A-Za-z0-9_-]+
    await keepPaired(o.dir, paired, o.ownImage, o.log);
    return;
  }
}

/** After pairing: keeps the image the server names and the enrollment challenge, if any. */
async function keepPaired(dir: string, paired: Paired, ownImage: () => Promise<string | undefined>, log: (line: string) => void) {
  // Only our registry's runner images, as the runner images workflow tags them, are kept or named.
  if (/^ghcr\.io\/polystartup\/dispand-runner:(sha-[0-9a-f]{7,40}|latest)$/.test(paired.image)) {
    writeDurable(join(dir, SERVER_IMAGE), `${paired.image}\n`);
    const own = await ownImage();
    if (own && own !== paired.image)
      log(
        `This Dispand names the runner image ${paired.image}; this container runs ${own}. If Dispand shows the runner as outdated, update it as its card says.`,
      ); // NOSONAR: the image matched our registry's pattern just above; `own` is this container's own image
  }
  if (paired.enrollmentChallenge) {
    writeDurable(join(dir, ENROLLMENT_CHALLENGE), paired.enrollmentChallenge, 0o600);
    log(
      "Your subscription enrolls once you sign in here: dispand-runner sign-in codex (or claude-code), then dispand-runner enroll codex (or claude-code), within 10 minutes.",
    );
  }
}
