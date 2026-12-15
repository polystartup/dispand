// The oldest CLIs sessions run on: the runner refuses an older one, and Settings says so. Nothing on
// the wire. `apps/runner/test/oldest-clis.test.ts` runs each of them.

/** The first Claude Code with `client_composed`, which keeps remote text from running built-in commands. */
export const MIN_CLAUDE = "2.1.248";
/** The Codex `apps/runner/src/codex/protocol` was generated from. */
export const MIN_CODEX = "0.166.0";

/** Whether dotted version `v` is at least `min` (numeric parts; anything unparsable is too old). */
export function atLeast(v: string | undefined, min: string): boolean {
  const parts = (s: string) => s.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (!v) return false;
  const [a, b] = [parts(v), parts(min)];
  for (let i = 0; i < b.length; i++) {
    const x = a[i] ?? 0;
    if (Number.isNaN(x)) return false;
    if (x !== b[i]) return x > b[i]!;
  }
  return true;
}

/** The oldest version of the CLI sessions run on, when the one a runner reports (`hello.clis`) is older. */
export function cliTooOld(kind: string, clis: { claude?: string; codex?: { version: string } }): string | undefined {
  const [version, min] = kind === "codex" ? [clis.codex?.version, MIN_CODEX] : [clis.claude, MIN_CLAUDE];
  return version && !atLeast(version, min) ? min : undefined;
}
