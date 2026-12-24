import { expect, test, type Page } from "@playwright/test";
import { addStep, defaultWorkflowDef } from "../../../packages/domain/src/workflows/model.ts";
import { FakeRunner } from "./fake-runner.ts";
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

/** The choices whose words are wider than their button, so they print over the next one. */
const spilling = (page: Page) =>
  page
    .getByRole("radiogroup")
    .evaluateAll((groups) =>
      groups.flatMap((group) => [...group.children]).flatMap((choice) => (choice.scrollWidth > choice.clientWidth ? [choice.textContent] : [])),
    );

let runner: FakeRunner | undefined;
test.afterEach(() => runner?.close());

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

    test("the Inbox: a question's choices and the run link, and the drawer", async ({ page }) => {
      await openApp(page);
      runner = await FakeRunner.pair(page, `Touch ${width} runner`);
      const harness = await rpc<{ id: string }>(page, "harnesses/create", {
        name: `Touch ${width} Claude`,
        runnerId: runner.runnerId,
        kind: "claude-code",
        permissionMode: "default",
      });
      const agent = await rpc<{ id: string }>(page, "agents/create", { name: `Touch ${width} asker`, harnessId: harness.id, systemPrompt: "" });
      const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: `Touch ask ${width}` });
      await rpc(page, "workflows/update", {
        id: workflow.id,
        name: `Touch ask ${width}`,
        def: {
          trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
          steps: [{ id: "n_ask", key: "ask", type: "agent", name: "Ask", agentId: agent.id, prompt: "Ask." }],
          edges: [{ from: "n_go", to: "n_ask" }],
        },
      });
      await rpc(page, "runs/start", { workflowId: workflow.id });
      const { start } = await runner.waitFor("session.start");
      const tone = {
        question: `What size at ${width}px?`,
        header: "Tone",
        options: [{ label: "Formal", description: "Reads like a letter" }, { label: "Casual" }],
        multiSelect: false,
      };
      runner.emit(start.sessionId, { type: "question", questionId: "rq_tone", payload: { kind: "choice", questions: [tone] } });
      await page.goto("/inbox");
      await hydrated(page);
      await expect(page.getByRole("article").filter({ hasText: tone.question })).toBeVisible();
      await touchable(page);

      // The phone's drawer, with its links.
      await page.getByRole("button", { name: "Open menu" }).click();
      await expect(page.getByRole("link", { name: "View All" })).toBeVisible();
      await touchable(page);
    });

    for (const language of ["en", "fr"])
      test(`the choices side by side each keep their words, in ${language}`, async ({ page }) => {
        await openApp(page);
        const speak = (to: string | null) =>
          page.request.post("/api/auth/update-user", { data: { language: to }, headers: { origin: test.info().project.use.baseURL! } });
        const agent = await writer(page);
        const workflow = await rpc<{ id: string }>(page, "workflows/create", { name: `Touch choices ${width} ${language}` });
        try {
          expect((await speak(language)).ok()).toBe(true);
          // What an agent may consult and escalate to, then what starts a trigger.
          await page.goto(`/settings/agents/${agent.id}`);
          await hydrated(page);
          await expect(page.getByRole("radiogroup").first()).toBeVisible();
          expect(await spilling(page)).toEqual([]);
          await page.goto(`/settings/agents/${agent.id}?tab=triggers`);
          await hydrated(page);
          await page
            .getByRole("button", { name: language === "fr" ? "Nouveau déclencheur" : "New trigger" })
            .first()
            .click();
          await expect(page.getByRole("dialog").getByRole("radio")).toHaveCount(6);
          expect(await spilling(page)).toEqual([]);
          await touchable(page);
          // What starts a workflow.
          await page.goto(`/settings/workflows/${workflow.id}`);
          await hydrated(page);
          await page.locator(".react-flow__node").first().click();
          await expect(page.getByRole("complementary").getByRole("radio")).toHaveCount(3);
          expect(await spilling(page)).toEqual([]);
        } finally {
          // Back to the browser's language for the specs that follow.
          expect((await speak(null)).ok()).toBe(true);
        }
      });

    test("lists, filters and forms: runs, audit, people, plugins, runners and a table's field", async ({ page }) => {
      await openApp(page);
      const table = await rpc<{ id: string }>(page, "tables/create", { name: `Touch ${width} table` });
      const routes = [
        "/settings/workflows/runs",
        "/audit",
        "/settings/people",
        "/settings/plugins",
        "/settings/harnesses/runners",
        `/settings/data/${table.id}`,
      ];
      for (const route of routes) {
        await page.goto(route);
        await hydrated(page);
        await expect(
          page
            .getByRole("main")
            .getByRole("heading")
            .or(page.getByRole("textbox", { name: "Table name" }))
            .first(),
        ).toBeVisible();
        await touchable(page);
      }
      // What opens from them.
      await page.goto("/settings/people");
      await hydrated(page);
      await page.getByRole("button", { name: "Invite person" }).click();
      await expect(page.getByLabel("Email address")).toBeVisible();
      await touchable(page);
      await page.goto(`/settings/data/${table.id}`);
      await hydrated(page);
      await page.getByRole("button", { name: "Add a field" }).click();
      await expect(page.getByLabel("Field name")).toBeVisible();
      await touchable(page);
      await page.goto("/settings/harnesses/runners");
      await hydrated(page);
      await page.getByRole("button", { name: "Add runner" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await touchable(page);
    });
  });
}
