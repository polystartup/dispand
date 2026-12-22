import type { Page } from "@playwright/test";
import { FakeRunner as Fake, type Api } from "@dispand/fakes/runner";

/** The page's app, as its signed-in person calls it (the page's cookies). */
function api(page: Page): Api {
  return {
    origin: new URL(page.url()).origin,
    post: async (path, body, headers) => {
      const res = await page.request.post(path, { data: body, ...(headers && { headers }) });
      return { status: res.status(), json: () => res.json() as Promise<unknown> };
    },
  };
}

/** `@dispand/fakes/runner`'s runner, paired by the page's signed-in manager (see there). */
export type FakeRunner = Fake;
export const FakeRunner = {
  request: (page: Page, name?: string) => Fake.request(api(page), name),
  pair: (page: Page, ...rest: Parameters<typeof Fake.pair> extends [Api, ...infer R] ? R : never) => Fake.pair(api(page), ...rest),
  collect: (page: Page, ...rest: Parameters<typeof Fake.collect> extends [Api, ...infer R] ? R : never) => Fake.collect(api(page), ...rest),
};
