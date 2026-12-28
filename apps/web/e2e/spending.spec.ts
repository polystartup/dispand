import { expect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { shoot } from "./budget-setup.ts";
import { rpc, writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

/** Whether the page scrolls sideways at its width. */
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

// The main project shares the owner its setup created, whom the page is signed in as, and the
// workspace's limits with every other spec: what this one changes, it puts back.
test("a manager pauses the workspace at a $0 budget, tops it up apart from its recurring budget, and a member reads it", async ({ page, browser, baseURL }) => {
  const before = await rpc<{ budget: { cents: number } | null }>(page, "spending/workspace");
  try {
    await page.goto("/settings/spending");
    await hydrated(page);
    await expect(page.getByRole("heading", { name: "Spending", level: 1 })).toBeVisible();
    const ask = page.getByRole("region", { name: "Which time zone do budgets count in?" });
    const summary = page.getByRole("region", { name: "Workspace budget" });
    await expect(summary).toBeVisible();
    if (await ask.isVisible()) {
      await ask.getByRole("button", { name: "Save" }).click();
      await expect(ask).toBeHidden();
    }

    // The recurring budget: previewed, then saved.
    await summary.getByRole("button", { name: /^(Edit recurring|Set) budget$/ }).click();
    const amount = summary.getByRole("textbox", { name: "Amount per month" });
    await amount.fill("20");
    await expect(summary.getByText("Each month: $20.")).toBeVisible();
    await summary.getByRole("button", { name: "Save budget" }).click();
    await expect(summary.getByRole("status").filter({ hasText: /^Saved/ })).toBeVisible();
    expect((await rpc<{ budget: { cents: number } }>(page, "spending/workspace")).budget.cents).toBe(2000);
    await page.keyboard.press("Escape");
    await expect(summary.getByRole("button", { name: "Edit recurring budget" })).toBeFocused();

    // The bar eases from the previous total on a new read, never on load, and jumps with reduced motion.
    await page.reload();
    await hydrated(page);
    const fill = page.locator("[data-slot='spending-fill']");
    await expect(fill).toBeAttached();
    expect(await fill.evaluate((el) => [el.getAnimations().length, getComputedStyle(el).transitionProperty, getComputedStyle(el).transitionDuration])).toEqual([
      0,
      "width",
      "0.335s",
    ]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await fill.evaluate((el) => getComputedStyle(el).transitionProperty)).toBe("none");
    await page.emulateMedia({ reducedMotion: null });

    // At $0 the workspace holds its work: its alert comes first, and a top-up says what it does before it saves.
    await rpc(page, "spending/setBudget", { scope: "workspace", cents: 0 });
    await page.reload();
    await hydrated(page);
    const alert = page.getByRole("region", { name: "This workspace: work paused" });
    await expect(alert).toBeVisible();
    await expect(summary.getByText("$0 budget")).toBeVisible();
    for (const width of [320, 390, 728, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await sideways(page), `sideways at ${width}`).toBe(false);
    }
    expect(await axeViolations(page)).toEqual([]);
    await shoot(page, "spending-paused");
    await page.setViewportSize({ width: 390, height: 844 });
    await shoot(page, "spending-paused-phone");
    await page.setViewportSize({ width: 1280, height: 900 });
    await alert.getByRole("button", { name: "Top up this period" }).click();
    // Above what the specs before it spent this month on the shared workspace, at unpriced models' dearest rates (about $1).
    await alert.getByRole("textbox", { name: "Add for this month" }).fill("5");
    await expect(alert.getByText(/^This month's limit becomes \$5\.00, with \$/)).toBeVisible();
    await expect(alert.getByText("Then it's back to the recurring $0 a month.")).toBeVisible();
    expect(await axeViolations(page)).toEqual([]);
    await alert.getByRole("button", { name: "Top up", exact: true }).click();
    // Once it lets the work go, the alert stays, renamed, until its editor is closed.
    await expect(page.getByRole("status").filter({ hasText: /^(Topped up|Saved, but)/ })).toBeVisible();
    expect((await rpc<{ budget: { cents: number } }>(page, "spending/workspace")).budget.cents).toBe(0);

    // A member: totals and states as text, no editor, and the page passes axe.
    const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
    const email = `spending-${Date.now()}@example.com`;
    const password = "a-member-password";
    const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email, role: "member" });
    const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
      headers: { "x-csrf-token": "orpc" },
      data: { json: { token, email, name: "Sam", password } },
    });
    expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
    const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    try {
      const member = await ctx.newPage();
      await member.goto("/login");
      await hydrated(member);
      await member.getByLabel("Email").fill(email);
      await member.getByLabel("Password").fill(password);
      await member.getByRole("button", { name: "Sign in" }).click();
      await expect(member).not.toHaveURL(/\/login/);
      await member.goto("/settings/spending");
      await hydrated(member);
      await member.getByText("Job limits and workspace settings").click();
      await expect(member.getByText("Managers change these.")).toBeVisible();
      await expect(member.getByRole("textbox")).toHaveCount(0);
      await expect(member.getByRole("button", { name: /budget|Top up/ })).toHaveCount(0);
      expect(await axeViolations(member)).toEqual([]);
    } finally {
      await ctx.close();
    }
  } finally {
    await rpc(page, "spending/setBudget", { scope: "workspace", cents: before.budget?.cents ?? null });
  }
});

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type HarnessPrices = { id: string; name: string; models: { model: string; rates: Rates; set: boolean; free: boolean; notSet: boolean }[] }[];

// Writer's harness, an OpenAI-compatible endpoint the shared workspace keeps: what this spec sets, it puts back.
test("a manager sets a model's prices under Model prices, opened by its link", async ({ page }) => {
  const { harnessId } = await writer(page);
  const harness = (await rpc<HarnessPrices>(page, "spending/prices")).find((h) => h.id === harnessId)!;
  const before = harness.models[0]!;
  try {
    await page.goto("/settings/spending#spending-prices");
    await hydrated(page);
    const prices = page.getByRole("table", { name: `Prices on ${harness.name}` });
    const verb = before.notSet ? "Set" : "Edit";
    await prices.getByRole("button", { name: `${verb} the prices of ${before.model} on ${harness.name}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Prices of ${before.model}, per million tokens` });
    await dialog.getByRole("radio", { name: "Its own prices" }).click();
    for (const [name, value] of [
      ["Input", "3"],
      ["Output", "15"],
      ["Cache read", "0.30"],
      ["Cache write", "3.75"],
    ] as const)
      await dialog.getByRole("textbox", { name }).fill(value);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    const row = prices.getByRole("row").filter({ has: page.getByRole("rowheader", { name: before.model, exact: true }) });
    await expect(row.getByRole("cell")).toHaveText(["$3", "$15", "$0.30", "$3.75", "Edit"]);
    const saved = (await rpc<HarnessPrices>(page, "spending/prices")).find((h) => h.id === harnessId)!.models.find((m) => m.model === before.model)!;
    expect(saved.rates).toEqual({ input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite: 3_750_000 });
  } finally {
    await rpc(page, "spending/setPrice", {
      harnessId,
      model: before.model,
      price: before.free ? { free: true } : before.set ? before.rates : null,
    });
  }
});
