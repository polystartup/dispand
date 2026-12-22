import { expect, test, type Page } from "@playwright/test";
import { addStep, defaultWorkflowDef } from "../../../packages/domain/src/workflows/model.ts";
import { rpc, writer } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";
import { coveredHandles, sidewaysOverflow, smallTargets } from "./touch.ts";

// A person on a phone touches with a finger: every control has a 44 by 44 pixel area to hit, and no page
// scrolls sideways. The pages are measured on a touch screen of 320 and 390 pixels.
test.use({ hasTouch: true, isMobile: true });

/** Fails with the controls that are too small, once what the page loads is there. */
async function touchable(page: Page) {
  await expect.poll(() => smallTargets(page), { timeout: 15_000 }).toEqual([]);
  expect(await sidewaysOverflow(page)).toBe(0);
  expect(await coveredHandles(page)).toEqual([]);
}

for (const width of [320, 390]) {
  test.describe(`${width}px wide`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
    });

    test("the workflow editor: every + and the link's ×, and the search dialog's close", async ({ page }) => {
      await openApp(page);
      const agent = await writer(page);
      const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: `Touch ${width}` });
      const step = (id: string, name: string) => ({ id, key: id.slice(2), type: "agent" as const, name, agentId: agent.id, prompt: "Go." });
      await rpc(page, "workflows/update", {
        id: workflow.id,
        name: `Touch ${width}`,
        def: {
          trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
          steps: [
            step("n_a", "Draft"),
            { id: "n_if", key: "if", type: "condition", name: "If", value: null, op: "equals", operand: "" },
            step("n_b", "Ship"),
            step("n_c", "Rethink"),
          ],
          edges: [
            { from: "n_go", to: "n_a" },
            { from: "n_a", to: "n_if" },
            { from: "n_if", to: "n_b", branch: "then" },
            { from: "n_if", to: "n_c", branch: "else" },
          ],
        },
      });
      await page.goto(`/settings/workflows/${workflow.id}`);
      await hydrated(page);
      // The "+" of every card and of the four links.
      await expect(page.getByRole("button", { name: /^Add a step/ })).toHaveCount(10);
      await touchable(page);

      // A selected link also shows its ×, beside its "+".
      const link = (await page.locator(".react-flow__edge-interaction").first().boundingBox())!;
      await page.touchscreen.tap(link.x + link.width / 2, link.y + link.height * 0.9);
      await expect(page.getByRole("button", { name: /^Remove the link/ })).toBeVisible();
      await touchable(page);

      await page.getByRole("button", { name: "Search workspace" }).click();
      await expect(page.getByRole("dialog", { name: "Search workspace" })).toBeVisible();
      await touchable(page);
    });

    test("the workflow editor: a loop with steps in it, and what follows it", async ({ page }) => {
      await openApp(page);
      const agent = await writer(page);
      const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: `Touch loop ${width}` });
      let def = defaultWorkflowDef("n_start");
      def = addStep(def, { after: "n_start" }, "n_loop", "loop");
      def = addStep(def, { loop: "n_loop" }, "n_a", "agent");
      def = addStep(def, { after: "n_loop" }, "n_after", "agent");
      def = { ...def, steps: def.steps.map((step) => (step.type === "agent" ? { ...step, agentId: agent.id, prompt: "Go." } : step)) };
      await rpc(page, "workflows/update", { id: workflow.id, name: `Touch loop ${width}`, def });
      await page.goto(`/settings/workflows/${workflow.id}`);
      await hydrated(page);
      await expect(page.getByRole("button", { name: /^Add a step/ })).toHaveCount(6);
      await touchable(page);
    });
  });
}
