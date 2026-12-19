import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

/** The WCAG levels an axe check covers. */
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/**
 * What axe finds on the page (or only in `include`), read once what is showing has settled: a dialog
 * or sheet fading in is scanned with its overlay half blended, and its text fails contrast (#1170).
 * Only animations that end are awaited: a spinner never finishes.
 */
export async function axeViolations(page: Page, include?: string) {
  await page.evaluate(async () => {
    // A frame first, so what was just opened has started its animation.
    await new Promise(requestAnimationFrame);
    await Promise.all(
      document
        .getAnimations()
        .flatMap((animation) => (Number.isFinite(animation.effect?.getComputedTiming().endTime) ? [animation.finished.catch(() => undefined)] : [])),
    );
  });
  const builder = new AxeBuilder({ page }).withTags(WCAG);
  return (await (include ? builder.include(include) : builder).analyze()).violations;
}
