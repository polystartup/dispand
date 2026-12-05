// The runner ships these exact upstream releases; changing the pin runs the same contract tests.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SKILLSHARE_VERSION = "0.30.6";
export const SKILLSHARE_RELEASES = {
  x64: { archive: "skillshare_0.30.6_linux_amd64.tar.gz", sha256: "d8ddea82f0a2679e68c2dfdcecb3353ee02a1ae12d4b209b8e0a7839b72607e9" },
  arm64: { archive: "skillshare_0.30.6_linux_arm64.tar.gz", sha256: "5ff78b6550c133806fc150c8f5494c4519da39c4151ddf13248456b8749a59a3" },
} as const;
export type SkillshareArch = keyof typeof SKILLSHARE_RELEASES;

export function verifySkillshare(arch: SkillshareArch, archive: Uint8Array): void {
  if (createHash("sha256").update(archive).digest("hex") !== SKILLSHARE_RELEASES[arch].sha256) {
    throw new Error(`Skillshare ${SKILLSHARE_VERSION} ${arch}: release checksum mismatch`);
  }
}

/** The longest a refusal's own wait is honoured: past it, the next attempt goes anyway. */
const MAX_WAIT_MS = 60_000;

/** How long a refusal asks to wait, in ms: its `Retry-After` (seconds or a date), else GitHub's rate-limit reset once none is left. */
function askedWait(response: Response): number | undefined {
  const retryAfter = response.headers.get("retry-after");
  const reset = response.headers.get("x-ratelimit-remaining") === "0" ? response.headers.get("x-ratelimit-reset") : null;
  const at = retryAfter ? (/^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter)) : reset ? Number(reset) * 1000 : NaN;
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), MAX_WAIT_MS) : undefined;
}

/**
 * Each archive (about 12 MB) downloads in seconds. A stalled transfer, and a refusal that may pass
 * (403, which the release host answers under load or a rate limit, 408, 429 and 5xx), are tried again
 * after a wait: as long as the host asks, else `backoffMs`; three attempts in all. Any other status fails at once.
 */
export async function downloadRelease(url: string, timeoutMs = 60_000, backoffMs = [2_000, 10_000]): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    let wait = backoffMs[attempt - 1] ?? 0;
    try {
      // The timeout covers the body too: transfers stall mid-body.
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        const error = new Error(`Skillshare release download failed (${response.status})`);
        if (![403, 408, 429].includes(response.status) && response.status < 500) throw Object.assign(error, { permanent: true });
        wait = askedWait(response) ?? wait;
        throw error;
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3 || (error as { permanent?: boolean }).permanent) throw error;
      console.warn(`Skillshare release download attempt ${attempt} failed (${String(error)}), retrying in ${wait} ms`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Cache only verified archives; extract the executable and its MIT license into the runner. */
export async function bundleSkillshare(dest: string, arch: SkillshareArch): Promise<string> {
  const release = SKILLSHARE_RELEASES[arch];
  const cache = new URL(`./node_modules/.cache/skillshare/${release.archive}`, import.meta.url);
  let archive: Buffer | undefined;
  try {
    archive = readFileSync(cache);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!archive) {
    archive = await downloadRelease(`https://github.com/runkids/skillshare/releases/download/v${SKILLSHARE_VERSION}/${release.archive}`);
    verifySkillshare(arch, archive);
    mkdirSync(new URL(".", cache), { recursive: true });
    writeFileSync(cache, archive);
  }
  verifySkillshare(arch, archive);
  mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", "-", "-C", dest, "skillshare", "LICENSE"], { input: archive });
  const binary = join(dest, "skillshare");
  chmodSync(binary, 0o755);
  return binary;
}
