import { expect, test, type Page } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";

// The shell's motion: quick, decelerating, never in the way, and the final state at once with reduced motion.

/** The drawer's and its veil's animation, read from their computed style. */
const drawer = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      ["sheet-content", "sheet-overlay"].map((slot) => {
        const style = getComputedStyle(document.querySelector(`[data-slot="${slot}"]`)!);
        // The veil is painted as an image: a color there would tint Safari's bottom bar (styles.css).
        return [slot, { duration: style.animationDuration, easing: style.animationTimingFunction, veil: style.backgroundImage, color: style.backgroundColor }];
      }),
    ),
  );

async function openDrawer(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/assistant?run=new");
  await hydrated(page);
  // Hidden from assistive technology while the drawer is open: found by its tag.
  const still = await page.locator("main").boundingBox();
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
  // The page under it stays where it was.
  expect(await page.locator("main").boundingBox()).toEqual(still);
}

test.describe("light", () => {
  test.use({ colorScheme: "light" });

  test("the phone drawer slides over a still page under a light veil, and closes faster than it opens", async ({ page }) => {
    await openDrawer(page);
    expect(await drawer(page)).toEqual({
      "sheet-content": { duration: "0.245s", easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", veil: expect.any(String), color: expect.any(String) },
      "sheet-overlay": {
        duration: "0.19s",
        easing: "ease-out",
        veil: "linear-gradient(rgba(28, 33, 56, 0.19), rgba(28, 33, 56, 0.19))",
        color: "rgba(0, 0, 0, 0)",
      },
    });
    // Read on the frame it starts closing, before it is gone.
    const closing = await page.evaluate(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise(requestAnimationFrame);
      const style = (slot: string) => getComputedStyle(document.querySelector(`[data-slot="${slot}"]`)!);
      return {
        drawer: [style("sheet-content").animationDuration, style("sheet-content").animationTimingFunction],
        veil: style("sheet-overlay").animationDuration,
      };
    });
    expect(closing).toEqual({ drawer: ["0.175s", "ease-in"], veil: "0.165s" });
    await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
  });

  test("with reduced motion the drawer is there at once", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openDrawer(page);
    const { "sheet-content": content, "sheet-overlay": overlay } = await drawer(page);
    expect(parseFloat(content!.duration)).toBeLessThan(0.001);
    expect(parseFloat(overlay!.duration)).toBeLessThan(0.001);
  });
});

/** Records each animation the page plays from script: what it animates and for how long. */
const recordAnimations = (page: Page) =>
  page.addInitScript(() => {
    const played: { on: string | null | undefined; duration: unknown }[] = ((window as unknown as { played: unknown[] }).played = []);
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (keyframes, options) {
      const timing = typeof options === "object" ? options : { duration: options };
      played.push({ on: timing.pseudoElement, duration: timing.duration });
      return animate.call(this, keyframes, options);
    };
  });
const played = (page: Page) => page.evaluate(() => (window as unknown as { played: unknown[] }).played.splice(0));

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`an agent's tab background moves to its neighbour, or fades after a jump (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await recordAnimations(page);
    const { id } = await writer(page);
    await page.goto(`/settings/agents/${id}?tab=triggers`);
    await hydrated(page);
    const tab = (name: string) => page.getByRole("tab", { name });
    await expect(tab("Triggers")).toHaveAttribute("aria-selected", "true");
    await tab("Jobs").click();
    await expect(tab("Jobs")).toHaveAttribute("aria-selected", "true");
    await tab("Settings").click();
    await expect(tab("Settings")).toHaveAttribute("aria-selected", "true");
    // Nothing moved as the page loaded: only the two changes, and none with reduced motion.
    expect(await played(page)).toEqual(
      reducedMotion === "reduce"
        ? []
        : [
            { on: "::before", duration: 190 },
            { on: "::before", duration: 140 },
          ],
    );
    expect(await axeViolations(page)).toEqual([]);
  });

  test(`a theme chosen in the menu crossfades the palettes (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion, colorScheme: "light" });
    await page.goto("/settings/agents");
    await hydrated(page);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: /^Theme/ }).click();
    const dark = page.getByRole("menuitemradio", { name: "Dark" });
    await expect(dark).toBeVisible();
    // Watched from before the choice until the crossfade's two layers have played (3 s at most): their length.
    const fade = page.evaluate(async () => {
      const seen = new Set<string>();
      const layers = () =>
        document.getAnimations().flatMap((a) => {
          const pseudo = (a.effect as KeyframeEffect).pseudoElement ?? "";
          return pseudo.startsWith("::view-transition-old") || pseudo.startsWith("::view-transition-new")
            ? [`${pseudo} ${String(a.effect?.getTiming().duration)}`]
            : [];
        });
      for (const end = performance.now() + 3000; performance.now() < end; await new Promise(requestAnimationFrame)) {
        const now = layers();
        now.forEach((layer) => seen.add(layer));
        if (seen.size >= 2 && now.length === 0) break;
      }
      return [...seen].sort();
    });
    await dark.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await fade).toEqual(reducedMotion === "reduce" ? [] : ["::view-transition-new(root) 245", "::view-transition-old(root) 245"]);
    await expect(page.locator("html")).not.toHaveAttribute("data-theme-fade");
    expect(await axeViolations(page)).toEqual([]);
    // Back to the system's, for the specs after this one.
    await page.evaluate(() => localStorage.removeItem("dispand-theme"));
  });
}
