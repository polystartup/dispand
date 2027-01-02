import { randomBytes } from "node:crypto";
import { arch, hostname, platform, release } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { PAIR_CONFIRM_PROTOCOL } from "@dispand/runner-protocol";
import pkg from "../package.json" with { type: "json" };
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
 * where a manager approves it; then waits, collecting with the secret, until it is approved, refused or
 * expired. An approval is saved (the token written) once confirmed: by the operator, asked on this
 * terminal (or on stdin with `DISPAND_PAIR_CONFIRM=1`, for a caller that relays it: a variable, which an
 * older runner ignores, so the caller needn't know its version); by `DISPAND_PAIR_APPROVER`, the
 * approver's email set on the machine beforehand; else, with neither, only when the approver may manage
 * the workspace's runners. Stops with what to tell the operator: `o.stop`, else throws `PairStop`.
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
    pairing = preparePairing(dir, { server, roots: values.root.map((root) => resolve(root)), ...keptConfig(dir) });
  } catch (err) {
    stop((err as Error).message);
  }
  const machine = {
    name: (process.env.DISPAND_MACHINE_NAME || hostname()).slice(0, 100),
    os: `${platform()} ${release()}`.slice(0, 100),
    arch: arch(),
    version: pkg.version,
  };
  const ask = process.stdin.isTTY || process.env.DISPAND_PAIR_CONFIRM === "1" ? askLine : undefined;
  await requestAndCollect({ server, dir, pairing, machine, ask, expected: process.env.DISPAND_PAIR_APPROVER, ...o });
}

/** Asks the operator on stdin: their line, or null once stdin ends. The question ends its line, for a caller that relays lines. */
async function askLine(question: string): Promise<string | null> {
  const lines = createInterface({ input: process.stdin });
  process.stdout.write(`${question}\n`);
  try {
    return await new Promise<string | null>((resolve) => {
      lines.once("line", resolve);
      lines.once("close", () => resolve(null));
    });
  } finally {
    lines.close();
  }
}

/** What the server names, as shown on the terminal: control and direction characters, which could rewrite or reorder what it shows, go. */
// eslint-disable-next-line no-control-regex -- control characters are what this removes
const shown = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "");

type Approval = { runnerId: string; approver: { name: string; email: string }; workspace: string; unasked: boolean };

/**
 * Whether this machine saves `approval`: its expected approver, when set, decides alone; else its operator,
 * asked; else, with nobody to ask, only an approver who may manage the workspace's runners.
 */
export async function decide(
  approval: Approval,
  o: { ask?: (question: string) => Promise<string | null>; expected?: string; log: (line: string) => void },
): Promise<boolean> {
  const { approver, workspace } = approval;
  // One field a line, each labeled: no value can pass for another.
  o.log(`Approved by: ${shown(approver.name)}\nEmail: ${shown(approver.email)}\nWorkspace: ${shown(workspace)}`);
  const expected = o.expected?.trim().toLowerCase();
  if (expected) {
    if (approver.email.trim().toLowerCase() === expected) return true;
    o.log(`DISPAND_PAIR_APPROVER expects ${shown(expected)}: this pairing is not saved.`);
    return false;
  }
  if (o.ask) {
    const answer = (await o.ask("Save this pairing? [y/N]"))?.trim().toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    o.log("This pairing is not saved.");
    return false;
  }
  if (approval.unasked) return true;
  o.log(
    "There is no terminal here to confirm this pairing on, so it is not saved. Pair again from a terminal (docker exec -it), or set DISPAND_PAIR_APPROVER to the approver's email on this machine first.",
  );
  return false;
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
  ask?: (question: string) => Promise<string | null>;
  expected?: string;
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
    `To pair this runner, open ${new URL(`/pair?code=${code}`, o.server).href}\nand approve it, signed in to the workspace it joins. Check that it shows ${code}. The code expires in 10 minutes.\nWaiting for approval…`,
  );
  for (;;) {
    await new Promise((r) => setTimeout(r, o.every ?? 2000));
    const collect = { secret, protocol: PAIR_CONFIRM_PROTOCOL };
    const res = await post("/runner/pair-collect", collect);
    if (res.status === 202) continue;
    if (res.status === 403) stop("the pairing was refused in Dispand");
    if (res.status === 401) stop("the pairing request expired: run the pair command again");
    if (!res.ok) stop(`pairing failed: HTTP ${res.status}`);
    const approval = approvalOf((await res.json()) as Partial<Approval>, stop);
    const accept = await decide(approval, o);
    const answered = await post("/runner/pair-collect", { ...collect, answer: { runnerId: approval.runnerId, accept } });
    if (answered.status === 401) stop("the pairing request expired: run the pair command again");
    if (!answered.ok) stop(`pairing failed: HTTP ${answered.status}`);
    if (!accept) stop("the pairing was declined on this machine: run the pair command again to pair it");
    const paired = (await answered.json()) as Paired;
    o.pairing.commit(paired.token, paired.runnerId);
    o.log(`Paired as runner ${paired.runnerId}. Config: ${join(o.dir, "config.json")}`); // NOSONAR: `commit` refused any id but [A-Za-z0-9_-]+
    await keepPaired(o.dir, paired, o.ownImage, o.log);
    return;
  }
}

/** The approval a collect answered, as the operator is shown it; anything else stops. */
function approvalOf(body: Partial<Approval>, stop: (message: string) => never): Approval {
  // A Dispand from before the confirmation hands the token at once: unsaved, as it showed no approver.
  if ("token" in body) return stop("this Dispand can't show who approved the pairing: pair with the runner image its Runners page names");
  const { runnerId, approver, workspace } = body;
  if (typeof runnerId !== "string" || typeof approver?.name !== "string" || typeof approver.email !== "string" || typeof workspace !== "string")
    return stop("pairing failed: the server sent no approval to confirm");
  return { runnerId, approver, workspace, unasked: body.unasked === true };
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
