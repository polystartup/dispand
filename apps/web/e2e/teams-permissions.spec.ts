import { expect, type Locator, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

type Scope = { organizationId: string; workspaceId: string };

/** "Change Admins" sits wholly in its column, clear of the sticky first one. */
async function clearOfFirstColumn(section: Locator, name: string) {
  const first = (await section.getByRole("columnheader").first().boundingBox())!;
  const button = (await section.getByRole("button", { name }).boundingBox())!;
  expect(button.x).toBeGreaterThanOrEqual(first.x + first.width);
}

/** The Teams and permissions section of People, open in `page`. */
async function openTeams(page: Page) {
  await page.goto("/settings/people");
  await hydrated(page);
  const section = page.getByRole("region", { name: "Teams and permissions" });
  await expect(section.getByRole("table")).toBeVisible();
  return section;
}

test("an Admin ticks a box: it saves, a member's open page follows without a reload, and an Admin removed meanwhile is refused", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  // The section alone, for the pull request; a dialog with what's around it.
  const shoot = (where: Page, name: string) =>
    where.locator("section[aria-labelledby=teams-title]").screenshot({
      path: testInfo.outputPath(`${name}.png`),
      animations: "disabled",
      // A phone's sticky header would cover the section's top.
      style: "[data-sky-header] { visibility: hidden; }",
    });

  // Lea, a member, who joins by invitation.
  const [scope] = await rpc<Scope[]>(page, "workspace/managed");
  const email = "lea-of-finance@example.test";
  const invited = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email, role: "member" });
  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    const lea = await ctx.newPage();
    await lea.goto("/invitation#" + invited.token);
    await lea.getByRole("button", { name: "Create an account" }).click();
    await lea.getByLabel("Email").fill(email);
    await lea.getByRole("button", { name: "Review invitation" }).click();
    await lea.getByLabel("Name").fill("Lea Martin");
    await lea.getByLabel("Password").fill("lea-of-finance-password");
    await lea.getByRole("button", { name: "Create account and accept" }).click();
    await expect(lea.getByText("Invitation accepted")).toBeVisible();
    const people = await rpc<{ userId: string; email: string }[]>(page, "workspace/people", scope);
    const leaId = people.find((p) => p.email === email)!.userId;

    // Finance reads the Audit and installs plugins; Lea is in it.
    const finance = await rpc<{ id: string }>(page, "workspace/createTeam", { name: "Finance", people: [leaId] });
    for (const permission of ["audit", "plugins"]) await rpc(page, "workspace/setTeamPermission", { team: finance.id, permission, held: true });

    // Lea reads Yes and No, and may not create a team.
    const hers = await openTeams(lea);
    await expect(hers.getByText(/Only Admins change what a team can do\./)).toBeVisible();
    await expect(hers.getByRole("checkbox")).toHaveCount(0);
    await expect(hers.getByRole("button", { name: "New team" })).toHaveCount(0);
    await shoot(lea, "teams-light-desktop-readonly");

    // The owner, an Admin, gives Members Manage teams: saved at once, and said.
    const section = await openTeams(page);
    const box = section.getByRole("checkbox", { name: "Members: Manage teams" });
    await expect(box).not.toBeChecked();
    await box.check();
    await expect(section.getByRole("status")).toHaveText("Saved. Members: Manage teams is now on.");
    const builtin = await rpc<{ teams: { builtin: string; permissions: string[] }[] }>(page, "workspace/builtinTeams");
    expect(builtin.teams.find((t) => t.builtin === "members")?.permissions).toEqual(["teams"]);

    // Lea's page, never reloaded, follows: the cell reads Yes, the change is said, and New team appears.
    await expect(hers.getByRole("status")).toHaveText("Changed by someone else: Members: Manage teams is now on.");
    await expect(hers.getByRole("button", { name: "New team" })).toBeVisible();

    expect(await axeViolations(page, "section[aria-labelledby=teams-title]")).toEqual([]);
    await clearOfFirstColumn(section, "Change Admins");
    await shoot(page, "teams-light-desktop");
    await page.emulateMedia({ colorScheme: "dark" });
    expect(await axeViolations(page, "section[aria-labelledby=teams-title]")).toEqual([]);
    await shoot(page, "teams-dark-desktop");
    await page.emulateMedia({ colorScheme: "light" });

    // On a phone: one card per team, opened with a tap.
    await page.setViewportSize({ width: 390, height: 844 });
    const members = section.getByRole("button", { name: /^Members/ });
    await expect(members).toHaveAttribute("aria-expanded", "false");
    await members.click();
    await expect(section.getByRole("checkbox", { name: "Members: Manage teams" })).toBeChecked();
    expect(await axeViolations(page, "section[aria-labelledby=teams-title]")).toEqual([]);
    // Nothing scrolls sideways on a phone.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shoot(page, "teams-light-phone");
    await page.emulateMedia({ colorScheme: "dark" });
    await shoot(page, "teams-dark-phone");
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1280, height: 720 });

    // Change Admins: Lea becomes one, and her page shows the boxes.
    await section.getByRole("button", { name: "Change Admins" }).click();
    const dialog = page.getByRole("dialog", { name: "Admins" });
    await expect(dialog.getByText("Organization's owner")).toBeVisible();
    await dialog.getByRole("checkbox", { name: /Lea Martin/ }).check();
    await page.screenshot({ path: testInfo.outputPath("teams-admins-dialog.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(section.getByRole("status")).toHaveText("Admins saved.");
    await expect(section.getByRole("button", { name: "Change Admins" })).toBeFocused();
    await expect(hers.getByRole("checkbox", { name: "Members: Set up tools" })).toBeVisible();

    // Her page stops hearing changes; the owner takes her out of Admins; her next tick is refused, and her page turns read-only.
    await lea.route("**/api/rpc/questions/stream**", (route) => route.abort());
    const hersAgain = await openTeams(lea);
    await expect(hersAgain.getByRole("checkbox", { name: "Members: Set up tools" })).toBeVisible();
    await rpc(page, "workspace/updateAdmins", { remove: [leaId] });
    // Clicked, not checked: refused, the box goes back at once.
    await hersAgain.getByRole("checkbox", { name: "Members: Set up tools" }).click();
    await expect(hersAgain.getByRole("alert")).toContainText("Only Admins change what a team can do. Your view is now read-only.");
    await expect(hersAgain.getByRole("checkbox")).toHaveCount(0);
    const after = await rpc<{ teams: { builtin: string; permissions: string[] }[] }>(page, "workspace/builtinTeams");
    expect(after.teams.find((t) => t.builtin === "members")?.permissions).toEqual(["teams"]);

    // In French, for a browser that asks for it: the longer label still fits its column.
    const fr = await browser.newContext({ baseURL, locale: "fr-FR", storageState: await page.context().storageState() });
    try {
      const french = await fr.newPage();
      await french.goto("/settings/people");
      await hydrated(french);
      const sectionFr = french.getByRole("region", { name: "Équipes et permissions" });
      await expect(sectionFr.getByRole("checkbox", { name: "Membres : Gérer les équipes" })).toBeChecked();
      await clearOfFirstColumn(sectionFr, "Modifier les administrateurs");
      await shoot(french, "teams-light-desktop-fr");
      await french.emulateMedia({ colorScheme: "dark" });
      await shoot(french, "teams-dark-desktop-fr");
    } finally {
      await fr.close();
    }
  } finally {
    await ctx.close();
  }
});
