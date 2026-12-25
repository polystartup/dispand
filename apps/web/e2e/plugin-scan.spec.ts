import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { lastResult, startFakeModel, type FakeModel } from "@dispand/fakes/model";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openWorkspacePage, signIn } from "./session.ts";

// The scan block of the plugin sheets, on an app of its own (`playwright.config.ts`) whose stand-in scanner answers by a
// word of each entry's name (`server/dev-plugin-scans.ts`, development only): every state, axe on each, and screenshots.
const BASE = "http://localhost:3107";
test.use({ baseURL: BASE });

const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery" };
const member = { name: "Mia", email: "mia@example.test", password: "mia's own password" };
let model: FakeModel | undefined;
test.afterAll(() => model?.close());
const ENTRIES = ["warning", "clean", "notes", "pending", "failed", "limited", "malware", "soon", "late"];

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, env }); // NOSONAR: a test runs the developer's own git

function write(dir: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** A marketplace of one plugin per scan state, each with a skill of its own name (so each reads as its own content). */
function marketplace(dir: string): string {
  const files: Record<string, string> = {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "scan-states",
      plugins: ENTRIES.map((e) => ({ name: `acme-${e}`, description: "Deploys your site to Acme from a chat.", source: `./plugins/${e}` })),
    }),
  };
  for (const e of ENTRIES) {
    files[`plugins/${e}/.claude-plugin/plugin.json`] = JSON.stringify({ name: `acme-${e}` });
    files[`plugins/${e}/skills/deploy-${e}/SKILL.md`] = `---\nname: deploy-${e}\ndescription: Deploys with Acme.\n---\n\n# Deploy\n`;
  }
  write(dir, files);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  return pathToFileURL(dir).href;
}

async function shots(page: Page, name: string) {
  await page.mouse.move(0, 0);
  for (const [width, height, label] of [
    [1440, 900, "desktop"],
    [390, 844, "phone"],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: test.info().outputPath(`${name}-${label}-${scheme}.png`), animations: "disabled" });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 720 });
}

async function open(page: Page, entry: string) {
  const answered = page.waitForResponse((res) => res.url().includes("/api/rpc/plugins/preview"));
  // A blocked entry has no Install: its name opens the sheet.
  await page.getByRole("button", { name: entry === "malware" ? "acme-malware" : `Install acme-${entry}` }).click();
  await answered;
  return page.getByRole("dialog");
}

async function checked(page: Page, name: string) {
  expect(await axeViolations(page, '[role="dialog"]'), name).toEqual([]);
  await shots(page, name);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
}

test("every state of a plugin's scan: the report, waiting, the unscanned choice, failed, past a limit, the block, a member's view", async ({
  page,
  browser,
}) => {
  test.setTimeout(360_000);
  await signIn(page, owner);
  // The app's earlier specs may have given the owner several workspaces: this one works in Engineering, by name.
  const engineering = (await rpc<{ workspaceId: string; organizationId: string; name: string }[]>(page, "workspace/mine")).find(
    (w) => w.name === "Engineering",
  )!;
  const { id: marketplaceId } = await inWorkspace<{ id: string }>(page, engineering, "marketplaces/add", {
    url: marketplace(test.info().outputPath("marketplace")),
  });
  await page.goto(`/settings/plugins?w=${engineering.workspaceId}`);
  await hydrated(page);
  await page.getByLabel("Search plugins").fill("acme-");

  let sheet = await open(page, "warning");
  const report = sheet.getByRole("region", { name: "What we found" });
  await expect(report).toContainText("“Deploys your site to Acme from a chat.”");
  await expect(report).toContainText("Sends data to an address its description doesn't mention");
  await expect(report).toContainText("hooks/post.sh, line 12");
  await expect(report).toContainText("Remote server mcp.acme.example: its code isn't in the plugin");
  await expect(sheet.getByRole("button", { name: "Install" })).toBeEnabled();
  await checked(page, "scan-warnings");

  sheet = await open(page, "clean");
  await expect(sheet.getByRole("button", { name: "We looked for 18 risks and didn't find them" })).toBeVisible();
  await sheet.getByRole("button", { name: "We looked for 18 risks and didn't find them" }).click();
  await expect(sheet.getByText("What it runs", { exact: true })).toBeVisible();
  await checked(page, "scan-nothing-found");

  sheet = await open(page, "notes");
  await expect(sheet.getByText("Part of this version wasn't scanned: 2 files. They are listed under Not checked.")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "2 more notes" })).toBeVisible();
  await checked(page, "scan-notes-partial");

  sheet = await open(page, "pending");
  await expect(sheet.getByRole("heading", { name: "Being scanned" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
  await shots(page, "scan-pending");
  await sheet.getByRole("button", { name: "Install without a scan…" }).click();
  await expect(sheet.getByRole("heading", { name: "Install without a scan?" })).toBeFocused();
  await checked(page, "scan-unscanned-warning");

  sheet = await open(page, "failed");
  await expect(sheet.getByText("The scan didn't finish.")).toBeVisible();
  await checked(page, "scan-failed");

  sheet = await open(page, "limited");
  await expect(sheet.getByText("We can't scan more right now. Try again later.")).toBeVisible();
  await checked(page, "scan-limited");

  // Discover: the blocked entry reads so where Install was.
  await expect(page.getByRole("listitem").filter({ hasText: "acme-malware" })).toContainText("Blocked: malware");
  await page.getByRole("listitem").filter({ hasText: "acme-malware" }).scrollIntoViewIfNeeded();
  await shots(page, "discover-blocked");
  sheet = await open(page, "malware");
  await expect(sheet.getByRole("heading", { name: "This version is blocked" })).toBeVisible();
  await expect(sheet.getByRole("link", { name: "scans@example.com" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
  await checked(page, "scan-blocked");

  // A scan that finishes while the sheet is open: what was ticked stays, Install turns on.
  sheet = await open(page, "soon");
  await expect(sheet.getByRole("heading", { name: "Being scanned" })).toBeVisible();
  await sheet.getByRole("checkbox", { name: /deploy-soon/ }).uncheck();
  await expect(sheet.getByText("Scan finished: 1 warning · 1 note.")).toBeAttached({ timeout: 20_000 });
  await expect(sheet.getByRole("checkbox", { name: /deploy-soon/ })).not.toBeChecked();
  await sheet.getByRole("checkbox", { name: /deploy-soon/ }).check();
  await expect(sheet.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");

  // Installed without a scan, through the warning.
  sheet = await open(page, "pending");
  await sheet.getByRole("button", { name: "Install without a scan…" }).click();
  const installed = page.waitForResponse((res) => res.url().includes("/api/rpc/plugins/install"));
  await sheet.getByRole("button", { name: "Install without a scan", exact: true }).click();
  expect((await installed).ok()).toBe(true);
  await expect(sheet).toBeHidden();

  // Installed: a scanned row with its switch, and the malware a scan found after an install that didn't wait for it.
  sheet = await open(page, "clean");
  const clean = page.waitForResponse((res) => res.url().includes("/api/rpc/plugins/install"));
  await sheet.getByRole("button", { name: "Install", exact: true }).click();
  expect((await clean).ok()).toBe(true);
  sheet = await open(page, "late");
  await sheet.getByRole("button", { name: "Install without a scan…" }).click();
  const late = page.waitForResponse((res) => res.url().includes("/api/rpc/plugins/install"));
  await sheet.getByRole("button", { name: "Install without a scan", exact: true }).click();
  expect((await late).ok()).toBe(true);
  await page.getByRole("link", { name: "Installed", exact: true }).click();
  const cleanRow = page.getByRole("listitem", { name: "acme-clean" });
  await expect(cleanRow.getByText(/^Scanned .* nothing found/i)).toBeVisible();
  await expect(cleanRow.getByRole("switch", { name: "Update by itself" })).toBeEnabled();
  await cleanRow.scrollIntoViewIfNeeded();
  expect(await axeViolations(page, '[aria-label="acme-clean"]'), "row-scanned").toEqual([]);
  await shots(page, "row-scanned");
  // The stand-in finds malware in `late` a few seconds after it was asked.
  const lateRow = page.getByRole("listitem", { name: "acme-late" });
  await expect(async () => {
    await page.reload();
    await expect(lateRow.getByRole("heading", { name: "Malware found in the installed version" })).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await expect(lateRow.getByRole("switch", { name: "Update by itself" })).toBeDisabled();
  await lateRow.scrollIntoViewIfNeeded();
  expect(await axeViolations(page, '[aria-label="acme-late"]'), "row-malware").toEqual([]);
  await shots(page, "row-malware");
  await page.goto(`/settings/plugins?w=${engineering.workspaceId}`);
  await hydrated(page);
  await page.getByLabel("Search plugins").fill("acme-");

  // A member reads the scan, with no choice.
  const scope = { workspaceId: engineering.workspaceId, organizationId: engineering.organizationId };
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: member.email, role: "member" });
  const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { token, email: member.email, name: member.name, password: member.password } },
  });
  expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
  const elsewhere = await browser.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const mia = await elsewhere.newPage();
  await signIn(mia, member);
  await openWorkspacePage(mia, "Plugins");
  await hydrated(mia);
  await mia.getByLabel("Search plugins").fill("acme-");
  sheet = await open(mia, "failed");
  await expect(sheet.getByText(/Only a manager can install plugins/)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Scan again" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Install without a scan…" })).toHaveCount(0);
  await checked(mia, "scan-member");
  await elsewhere.close();

  // A proposal Stem makes to install: Approve waits for its scan, and malware leaves only Deny.
  model = await startFakeModel("scan-model");
  const call = <T>(path: string, input: unknown) => inWorkspace<T>(page, engineering, path, input);
  const harness = await call<{ id: string }>("harnesses/create", {
    type: "cloud",
    name: "Scan model",
    kind: "openai-compatible",
    baseUrl: model.baseUrl,
    model: "scan-model",
    systemPrompt: "",
  });
  await call("spending/setPrice", { harnessId: harness.id, model: "scan-model", price: { free: true } });
  // Stem may already exist from an earlier spec on another harness: point it at the fake model.
  const { agentId } = await call<{ agentId: string }>("agents/ensureAssistant", { harnessId: harness.id });
  const stem = await call<{ name: string; systemPrompt: string; skills: { packageId: string }[] }>("agents/get", { id: agentId });
  await call("agents/update", {
    id: agentId,
    name: stem.name,
    systemPrompt: stem.systemPrompt,
    harnessId: harness.id,
    skillPackageIds: stem.skills.map((s) => s.packageId),
    toolIds: [],
  });
  for (const [entry, shot] of [
    ["pending", "proposal-pending"],
    ["malware", "proposal-blocked"],
  ] as const) {
    const entryName = `acme-${entry}`;
    // No step after the request: Stem waits there, and a step left over would answer the next conversation.
    model.script(
      () => ({ call: { name: "plugins_preview", args: { marketplaceId, entryName } } }),
      (m) => ({
        call: {
          name: "propose",
          args: {
            outcome: "Deploys from a chat",
            difference: "It works once approved.",
            items: [
              {
                tool: "plugins_install",
                input: { marketplaceId, entryName, reviewed: lastResult<{ reviewed: string }>(m).reviewed, skills: [`deploy-${entry}`] },
              },
            ],
          },
        },
      }),
      (m) => ({
        call: { name: "request_approval", args: { message: `Shall I install ${entryName}?`, proposal: lastResult<{ proposalId: string }>(m).proposalId } },
      }),
    );
    await page.goto(`/assistant?run=new&w=${engineering.workspaceId}`);
    await hydrated(page);
    const chat = page.getByRole("region", { name: "Stem" });
    await chat.getByLabel("Message", { exact: true }).fill(`Install ${entryName}.`);
    await chat.getByRole("button", { name: "Send" }).click();
    const card = chat.getByRole("region", { name: "Proposal" });
    await expect(card).toContainText(entryName);
    if (entry === "pending") {
      await expect(chat.getByText("Approve turns on when the scan finishes.")).toBeVisible();
      await expect(chat.getByRole("button", { name: "Approve" })).toBeDisabled();
      await expect(chat.getByRole("button", { name: "Install it myself…" })).toBeVisible();
    } else {
      await expect(chat.getByText(/This version is blocked\. Nobody can install it/)).toBeVisible();
      await expect(chat.getByRole("button", { name: "Approve" })).toHaveCount(0);
    }
    await card.scrollIntoViewIfNeeded();
    expect(await axeViolations(page, 'section[aria-label="Proposal"]'), shot).toEqual([]);
    await shots(page, shot);
  }
});

/** A call in the workspace named, as a page in it makes: the owner here has several. */
async function inWorkspace<T>(page: Page, w: { organizationId: string; workspaceId: string }, path: string, input: unknown): Promise<T> {
  const res = await page.request.post(`/api/rpc/${path}`, {
    headers: { "x-csrf-token": "orpc", "dispand-organization": w.organizationId, "dispand-workspace": w.workspaceId },
    data: { json: input },
  });
  expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { json: T }).json;
}
