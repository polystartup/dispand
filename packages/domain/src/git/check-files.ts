/**
 * Which files of a push may change what a Job's check proves, by their names alone (`stage.ts` flags them on the publish card):
 * a hint for whoever approves, never a proof. A push none matches may still change the tests.
 */

// Test-looking paths: a tests folder, or a test file's own name.
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$/;
// Files that decide what a test command runs.
const RUNNER_FILES = new Set(["Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", ".justfile", "pytest.ini", "tox.ini", "conftest.py"]);
const RUNNER_CONFIG = /^(vitest|vite|jest|playwright)\.(config|workspace)\.[cm]?[jt]s$/;

/** The paths a check's command names: words with a folder or an extension, never an option, a variable or an address. */
export function commandPaths(command: string | undefined): string[] {
  if (!command) return [];
  return [
    ...new Set(
      command
        .split(/[\s;&|()<>'"=`]+/)
        .filter((w) => w && !w.startsWith("-") && !w.startsWith("$") && !w.includes("://") && (w.includes("/") || /\.\w+$/.test(w)))
        .map((w) => w.replace(/^\.\//, "").replace(/\/+$/, "")),
    ),
  ];
}

/** Whether `path` looks like a test, a file that decides what the check runs, or one its command names (or lies under). */
export function isCheckFile(path: string, named: string[]): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return TEST_PATH.test(path) || RUNNER_FILES.has(name) || RUNNER_CONFIG.test(name) || named.some((n) => path === n || path.startsWith(`${n}/`));
}

/** Whether a package.json's `scripts` differ between two versions: unreadable or not JSON counts as changed. */
export function scriptsChanged(before: string | null, after: string | null): boolean {
  const scripts = (text: string | null) => {
    if (text === null) return "{}";
    try {
      const parsed: unknown = JSON.parse(text);
      return JSON.stringify((parsed as { scripts?: unknown } | null)?.scripts ?? {});
    } catch {
      return null;
    }
  };
  const a = scripts(before);
  const b = scripts(after);
  return a === null || b === null || a !== b;
}
