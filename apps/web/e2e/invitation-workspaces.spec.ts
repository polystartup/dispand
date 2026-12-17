import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { accountMenu, signIn } from "./session.ts";

// The organization's owner invites one person to two workspaces, a role in each, and the person joins both. On the app
// of consent-escalation.spec.ts (`playwright.config.ts`), the one whose organizations may have several workspaces
// (`DISPAND_UNLIMITED_WORKSPACES`, development only): the other apps keep one, as a self-hosted install does.
const BASE = "http://localhost:3107";
test.use({ baseURL: BASE });

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const owner = { name: "Ada", email: "ada@example.com", password: "correct horse battery" };
const recipient = { name: "Kim", email: "kim@example.test", password: "kim's own password" };
type Workspace = { organizationId: string; workspaceId: string; name: string };

/** The page in light then dark, kept with the test's output. */
async function shot(page: Page, name: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: test.info().outputPath(`${name}-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("the owner invites a new person to two workspaces with a role in each, and they join both at once", async ({ page, browser }) => {
  await signIn(page, owner);
  const mine = () => rpc<Workspace[]>(page, "workspace/mine");
  const [engineering] = await mine();
  const asOwner = { "x-csrf-token": "orpc", "dispand-organization": engineering!.organizationId };
  if (!(await mine()).some((w) => w.name === "Finance")) {
    const created = await page.request.post("/api/rpc/workspace/create", { headers: asOwner, data: { json: { name: "Finance" } } });
    expect(created.ok(), `workspace/create: ${created.status()}`).toBe(true);
  }
  const finance = (await mine()).find((w) => w.name === "Finance")!;

  await page.goto(`/settings/people?w=${engineering!.workspaceId}`);
  await hydrated(page);
  await page.getByRole("button", { name: "Invite person" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite person" });
  await dialog.getByLabel("Email address").fill(recipient.email);
  // This workspace is preselected as Member; Finance is added as Manager.
  await expect(dialog.getByLabel("Engineering")).toHaveValue("member");
  await dialog.getByLabel("Finance").selectOption("manager");
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').withTags(WCAG).analyze()).violations).toEqual([]);
  await shot(page, "invite-several");
  await dialog.getByRole("button", { name: "Create link" }).click();
  const link = await page.getByRole("textbox", { name: "Invitation link" }).inputValue();
  expect(link).toMatch(/\/invitation#[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "Done" }).click();
  // Each workspace lists its own part: here, Kim as a member.
  await expect(page.getByText(recipient.email, { exact: true })).toBeVisible();

  const elsewhere = await browser.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  try {
    const kim = await elsewhere.newPage();
    await kim.goto(new URL(link).pathname + new URL(link).hash);
    await hydrated(kim);
    await kim.getByRole("button", { name: "Create an account" }).click();
    await kim.getByLabel("Email").fill(recipient.email);
    await kim.getByRole("button", { name: "Review invitation" }).click();
    const workspaces = kim.getByRole("definition").filter({ has: kim.getByRole("list") });
    await expect(workspaces.getByRole("listitem")).toHaveText(["Engineering · Member", "Finance · Manager"]);
    await expect(kim.getByText("Ada", { exact: true })).toBeVisible();
    expect((await new AxeBuilder({ page: kim }).withTags(WCAG).analyze()).violations).toEqual([]);
    await shot(kim, "invitation-several");
    await kim.getByLabel("Name").fill(recipient.name);
    await kim.getByLabel("Password").fill(recipient.password);
    await kim.getByRole("button", { name: "Create account and accept" }).click();
    await expect(kim.getByText("Invitation accepted")).toBeVisible();

    // The same person has different navigation in each workspace.
    await kim.goto(`/help?w=${engineering!.workspaceId}`);
    await hydrated(kim);
    const menu = await accountMenu(kim);
    await expect(menu.getByRole("menuitem", { name: "Audit", exact: true })).toHaveCount(0);
    await menu.getByRole("menuitem", { name: "Workspace Engineering, switch workspace" }).click();
    const picker = kim.getByRole("dialog", { name: "Switch workspace" });
    await expect(picker.getByRole("button", { name: "Engineering" })).toHaveAttribute("aria-current", "true");
    expect((await new AxeBuilder({ page: kim }).include('[role="dialog"]').withTags(WCAG).analyze()).violations).toEqual([]);
    const saved = kim.waitForResponse(
      (res) => res.url().endsWith("/api/auth/update-user") && res.ok() && res.request().postData()!.includes(finance.workspaceId),
    );
    await picker.getByRole("button", { name: "Finance" }).click();
    await expect(kim).toHaveURL((url) => url.searchParams.get("w") === finance.workspaceId && url.pathname === "/assistant");
    // The newly created workspace opens the first-launch assistant after Home resolves.
    await expect(kim.getByRole("button", { name: "Connect" })).toBeVisible();
    const financeMenu = await accountMenu(kim);
    await expect(financeMenu.getByRole("menuitem", { name: "Workspace Finance, switch workspace" })).toBeVisible();
    await expect(financeMenu.getByRole("menuitem", { name: "Audit", exact: true })).toBeVisible();
    await saved;

    // Another tab, opened later in their first workspace, doesn't count: they sign out from Finance. It is sent to the sign-in page too, and opens Finance.
    const later = await elsewhere.newPage();
    const savedLater = later.waitForResponse(
      (res) => res.url().endsWith("/api/auth/update-user") && res.ok() && res.request().postData()!.includes(engineering!.workspaceId),
    );
    await later.goto(`/help?w=${engineering!.workspaceId}`);
    await savedLater;
    await kim.keyboard.press("Escape");
    await (await accountMenu(kim)).getByRole("menuitem", { name: "Sign out" }).click();
    await expect(later).toHaveURL(/\/login$/);
    await later.getByLabel("Email").fill(recipient.email);
    await later.getByLabel("Password").fill(recipient.password);
    await later.getByRole("button", { name: "Sign in" }).click();
    await expect(later).toHaveURL((url) => url.searchParams.get("w") === finance.workspaceId);
  } finally {
    await elsewhere.close();
  }

  // Kim's next sign-in, in a browser that has never seen them, opens the workspace they last worked in, not their first.
  const another = await browser.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  try {
    const kim = await another.newPage();
    await kim.goto("/");
    await hydrated(kim);
    await kim.getByLabel("Email").fill(recipient.email);
    await kim.getByLabel("Password").fill(recipient.password);
    await kim.getByRole("button", { name: "Sign in" }).click();
    await expect(kim).toHaveURL((url) => url.searchParams.get("w") === finance.workspaceId);
  } finally {
    await another.close();
  }

  const directory = await page.request.post("/api/rpc/organization/directory", { headers: asOwner, data: {} });
  const people = (await directory.json()).json.people as { email: string; role: string; workspaces: { workspaceId: string; role: string }[] }[];
  const kim = people.find((p) => p.email === recipient.email)!;
  expect(kim.role).toBe("member");
  expect(kim.workspaces).toEqual(
    expect.arrayContaining([
      { workspaceId: engineering!.workspaceId, role: "member" },
      { workspaceId: finance.workspaceId, role: "manager" },
    ]),
  );
  expect(kim.workspaces).toHaveLength(2);
});
