import { expect, type Page } from "@playwright/test";

/**
 * Waits until the page's handlers are attached (`data-hydrated`, set by the route under the root once React has
 * taken it over, `useHydratedMark`): before that, a click does nothing, a form submits natively and a shortcut is lost.
 * The first load of a page compiles it on the dev server, seconds on a busy machine.
 */
export const hydrated = (page: Page) => expect(page.locator("html")).toHaveAttribute("data-hydrated", { timeout: 20_000 });
