import { expect, test, type Page } from "@playwright/test";
import { hydrated } from "./hydrated.ts";

// The shell's motion: quick, decelerating, never in the way, and the final state at once with reduced motion.

/** The drawer's and its veil's animation, read from their computed style. */
const drawer = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      ["sheet-content", "sheet-overlay"].map((slot) => {
        const style = getComputedStyle(document.querySelector(`[data-slot="${slot}"]`)!);
        return [slot, { duration: style.animationDuration, easing: style.animationTimingFunction, veil: style.backgroundColor }];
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
      "sheet-content": { duration: "0.245s", easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", veil: expect.any(String) },
      "sheet-overlay": { duration: "0.19s", easing: "ease-out", veil: "rgba(28, 33, 56, 0.19)" },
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
