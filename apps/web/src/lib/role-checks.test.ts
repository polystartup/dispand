import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// What a screen offers follows the permission its procedure takes (`useCan`, from `workspace.mine`), so the screen and the
// server agree. A check of the role itself stays only where it is about the role: an owner's action, someone's role shown,
// a table only managers open, or a server check that still reads the role. A new one fails here until it is listed with why.

const src = join(import.meta.dirname, "..");
const sources = readdirSync(src, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.startsWith("test/"))
  .sort();

/** A comparison of a role to owner, manager or member, either way round, or the role helper. */
const ROLE_CHECK = /\brole\s*[!=]==\s*"(?:owner|manager|member)"|"(?:owner|manager|member)"\s*[!=]==\s*[\w?.]*\brole\b|\bmanagesWorkspace\(/g;

/** Each file's role checks: how many, and why each is about the role. */
const LEFT: Record<string, [count: number, reason: string]> = {
  "components/chat/SetupPart.tsx": [2, "one flag for steps of several kinds (models, runners, tools, drafts), whose procedures are being changed in other PRs"],
  "components/dashboard/BuiltPage.tsx": [1, "a page's manager powers: the procedure is being changed in another PR"],
  "components/dashboard/PageVersions.tsx": [1, "restoring a page with manager powers: the procedure is being changed in another PR"],
  "components/questions/ProposalSummary.tsx": [1, "a proposal's manager items: the procedure is being changed in another PR"],
  "components/settings/JobRights.tsx": [1, "tables only managers open: the manager role until tables take access lists"],
  "components/settings/OrganizationPeople.tsx": [3, "someone's role shown, and the owner's own row"],
  "components/settings/TeamDialog.tsx": [1, "the organization's owner is in Admins by their role"],
  "components/settings/ToolSheet.tsx": [3, "a tool's accounts and its refresh, as the server shows them: the procedure is being changed in another PR"],
  "components/shell/HeldNotice.tsx": [1, "releasing a held workspace is the organization's owner's"],
  "components/shell/WorkspaceSearch.tsx": [1, "people found open the people page, whose directory is being changed in another PR"],
  "lib/roles.ts": [2, "the role helper itself"],
  "lib/workspace.tsx": [1, "a table only managers open is refused to a former manager: only their role says why"],
  "routes/_app.settings.data.$tableId.tsx": [1, "tables only managers open: the manager role until tables take access lists"],
  "routes/_app.settings.harnesses.index.tsx": [1, "the files limit is the organization's owner's"],
  "routes/_app.settings.people.tsx": [5, "the owner's sections, someone's role shown, and the names workspace.managed lists by the role"],
  "routes/_app.settings.people_.load.tsx": [1, "loading a copy is the organization's owner's"],
  "routes/_app.settings.tools.tsx": [1, "a tool's private accounts, as the server lists them: the procedure is being changed in another PR"],
  "routes/_app.settings.workflows.runs.$runId.tsx": [1, "a Job's steps: Take over's procedure is being changed in another PR"],
};

test("role checks › each one left in the app is listed with why it is about the role", () => {
  const found: Record<string, number> = {};
  for (const file of sources) {
    const count = readFileSync(join(src, file), "utf8").match(ROLE_CHECK)?.length ?? 0;
    if (count) found[file] = count;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(LEFT).map(([file, [count]]) => [file, count])));
});

const every = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? every(path) : /\.(tsx?|jsx?)$/.test(name) ? [path] : [];
  });

// With a third role, "not a member" no longer means "manages": say who manages with `manages(role)`.
test('no check reads a role as `!== "member"`', () => {
  const found = every(join(import.meta.dirname, "..")).filter(
    (path) => !path.endsWith("role-checks.test.ts") && /role\s*!==?\s*["']member["']/.test(readFileSync(path, "utf8")),
  );
  expect(found).toEqual([]);
});
