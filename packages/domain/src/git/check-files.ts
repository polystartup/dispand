/**
 * Which files of a push may change what a Job's check proves, by their names alone (`stage.ts` flags them on the publish card):
 * a hint for whoever approves, never a proof. A push none matches may still change the tests.
 */

// Test-looking paths: a tests folder, or a test file's own name (string tests, linear however long a name a push holds).
const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec"]);
const isTestName = (name: string) =>
  [".test.", ".spec."].some((m) => {
    const at = name.indexOf(m);
    return at >= 0 && at + m.length < name.length;
  });
// Files that decide what a test command runs.
const RUNNER_FILES = new Set(["Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", ".justfile", "pytest.ini", "tox.ini", "conftest.py"]);
const RUNNER_CONFIG = /^(vitest|vite|jest|playwright)\.(config|workspace)\.[cm]?[jt]s$/;

/** The paths a check's command names: words with a folder or an extension, never an option, a variable or an address. */
export function commandPaths(command: string | undefined): string[] {
  if (!command) return [];
  return [
    ...new Set(
      // A quoted word whole (a path may hold spaces), else a run of what no shell takes as a separator.
      Array.from(command.matchAll(/"([^"]*)"|'([^']*)'|[^\s;&|()<>'"=`]+/g), (m) => m[1] ?? m[2] ?? m[0])
        .filter((w) => w && !w.startsWith("-") && !w.startsWith("$") && !w.includes("://") && (w.includes("/") || /\.\w+$/.test(w)))
        .map((w) => w.replace(/^\.\//, "").replace(/\/+$/, "")),
    ),
  ];
}

/** Whether `path` looks like a test, a file that decides what the check runs, or one its command names (or lies under). */
export function isCheckFile(path: string, named: string[]): boolean {
  const parts = path.split("/");
  const name = parts.pop()!;
  return (
    isTestName(name) ||
    parts.some((p) => TEST_DIRS.has(p)) ||
    RUNNER_FILES.has(name) ||
    RUNNER_CONFIG.test(name) ||
    named.some((n) => path === n || path.startsWith(`${n}/`))
  );
}

/** A package.json's `scripts`, as one string to compare: `{}` for no file, null for one that isn't JSON. */
export function scriptsOf(text: string | null): string | null {
  if (text === null) return "{}";
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify((parsed as { scripts?: unknown } | null)?.scripts ?? {});
  } catch {
    return null;
  }
}

/** Whether two `scriptsOf` differ: one unreadable counts as changed. */
export const scriptsChanged = (before: string | null, after: string | null) => before === null || after === null || before !== after;
