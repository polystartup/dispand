import { expect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { rpc, writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// The main project shares the owner its setup created, whom the page is signed in as, and the
// workspace's limits with every other spec: what this one changes, it puts back.
test("a manager lowers the workspace's budget, and a member reads it as text", async ({ page, browser, baseURL }) => {
  const before = await rpc<{ budget: { cents: number } | null }>(page, "spending/workspace");
  try {
    await page.goto("/settings/spending");
    await hydrated(page);
    await expect(page.getByRole("heading", { name: "Spending", level: 1 })).toBeVisible();
    // Once its settings have loaded: the time zone is asked with them, until one is saved, the browser's filled in.
    const settings = page.getByRole("region", { name: "This workspace" });
    await expect(settings).toBeVisible();
    const ask = page.getByRole("region", { name: "Which time zone do budgets count in?" });
    if (await ask.isVisible()) {
      await ask.getByRole("button", { name: "Save" }).click();
      await expect(ask).toBeHidden();
    }
    await settings.getByRole("textbox", { name: "Monthly budget for this workspace" }).fill("20");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await expect(page.getByText(/ left · resets on /)).toContainText(/^\$\d+\.\d\d left/);
    expect((await rpc<{ budget: { cents: number } }>(page, "spending/workspace")).budget.cents).toBe(2000);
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

    // A member: the same values, as text, and the page passes axe.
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
      await expect(member.getByText("Managers change these.")).toBeVisible();
      await expect(member.getByRole("textbox")).toHaveCount(0);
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
test("a manager sets a model's prices under Prices", async ({ page }) => {
  const { harnessId } = await writer(page);
  const harness = (await rpc<HarnessPrices>(page, "spending/prices")).find((h) => h.id === harnessId)!;
  const before = harness.models[0]!;
  try {
    await page.goto("/settings/spending");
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
