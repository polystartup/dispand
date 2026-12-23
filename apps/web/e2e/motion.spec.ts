import { expect as baseExpect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { startFakeModel } from "@dispand/fakes/model";
import { rpc, stem } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });

type Started = { name: string; duration: number; focus: string | null };

/** Records, from now on, each CSS animation that starts: its keyframes, its duration, and what has the focus then. */
async function watchAnimations(page: Page) {
  await page.evaluate(() => {
    const started: Started[] = [];
    (window as unknown as { started: Started[] }).started = started;
    document.addEventListener(
      "animationstart",
      (event) => {
        // From the style, which outlives an animation already over (reduced motion's 0.01 ms).
        const seconds = getComputedStyle(event.target as Element).animationDuration;
        started.push({
          name: event.animationName,
          duration: Math.round(Number.parseFloat(seconds) * 100_000) / 100,
          focus: document.activeElement?.getAttribute("aria-label") ?? null,
        });
      },
      true,
    );
  });
}
const started = (page: Page, name: string) =>
  page.evaluate((name) => (window as unknown as { started: Started[] }).started.filter((s) => s.name === name), name);

async function noViolations(page: Page, include?: string) {
  const found = await axeViolations(page, include);
  baseExpect(found.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

// The durations the design asks for, or, with reduced motion, the app's 0.01 ms (tokens.css): the final state at once.
for (const motion of ["no-preference", "reduce"] as const) {
  const ms = (designed: number) => (motion === "reduce" ? 0.01 : designed);

  test.describe(`with ${motion} motion`, () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: motion }));

    // Not a 0.01 ms transition: every element's `transition-property` is `all`, so one would start on any change of
    // style and the old box would show until the next frame (a read just after a resize saw the previous size).
    if (motion === "reduce")
      test("a change of style lands at once: nothing transitions", async ({ page }) => {
        await openApp(page);
        await expect(page.locator("body")).toHaveCSS("transition-property", "none");
      });

    test("Stem's first send fades its greeting as the message comes in, the composer kept focused; the turn's steps fold as it ends", async ({ page }) => {
      await openApp(page);
      const model = await startFakeModel(`motion-${motion}`);
      let end = () => {};
      // What this spec changes on the chain's shared owner, put back in `finally`.
      let restoreStem: () => Promise<unknown> = async () => {};
      let harnessId: string | undefined;
      try {
        const hold = new Promise<void>((resolve) => (end = resolve));
        model.script(
          () => ({ text: "Looking.", call: { name: "lookup", args: { what: "agents" } } }),
          () => ({ text: "Two agents run the same report.", hold }),
        );
        const harness = await rpc<{ id: string }>(page, "harnesses/create", {
          type: "cloud",
          name: `Motion model (${motion})`,
          kind: "openai-compatible",
          baseUrl: model.baseUrl,
          model: `motion-${motion}`,
          systemPrompt: "",
        });
        harnessId = harness.id;
        // Free, so Stem's daily budget never pauses the turn whatever ran before.
        await rpc(page, "spending/setPrice", { harnessId: harness.id, model: `motion-${motion}`, price: { free: true } });
        // Stem as it is, or started on a lasting harness (Writer's), so what `finally` puts back outlives this spec.
        await stem(page);
        const { agentId } = await rpc<{ agentId: string }>(page, "agents/assistant");
        const agent = await rpc<{ name: string; systemPrompt: string; harnessId: string; skills: { packageId: string }[] }>(page, "agents/get", {
          id: agentId,
        });
        // Stem chooses no tool of its own (its platform skill brings them), as the other specs set it.
        const onHarness = (id: string) =>
          rpc(page, "agents/update", {
            id: agentId,
            name: agent.name,
            harnessId: id,
            systemPrompt: agent.systemPrompt,
            skillPackageIds: agent.skills.map((s) => s.packageId),
            toolIds: [],
          });
        await onHarness(harness.id);
        restoreStem = () => onHarness(agent.harnessId);
        // Stem's harness was read before it changed: a new load reads it.
        await openApp(page);

        const chat = page.getByRole("region", { name: "Stem" });
        const field = chat.getByLabel("Message", { exact: true });
        await expect(chat.getByText("Let's get to work.")).toBeVisible();
        // The composer's picker gets its label and its "Agent default" line once the agents and harnesses load: 16 px more
        // composer, and the greeting centred above it moves. Measured after, so the greeting only moves as the spec makes it.
        await expect(chat.getByText("Agent default")).toBeVisible();
        const mark = chat.locator(".stem-mark");
        const starter = chat.getByRole("button", { name: "Set up an agent" });
        for (const size of [
          { width: 320, height: 568 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(size);
          await expect(starter).toBeVisible();
          await expect(mark).toBeInViewport({ ratio: 1 });
          await expect(chat.getByRole("button", { name: "Jump to latest message" })).toHaveCount(0);
          await expect(chat.getByText(/^Only you can read this conversation until/)).toBeInViewport({ ratio: 1 });
          const position = await mark.boundingBox();
          await field.fill("H");
          await expect(starter).toBeHidden();
          baseExpect(await mark.boundingBox()).toEqual(position);
          await field.clear();
          await expect(starter).toBeVisible();
          baseExpect(await mark.boundingBox()).toEqual(position);
        }
        await watchAnimations(page);
        await field.fill("Review my workspace.");
        await field.press("Enter");
        await expect(chat.getByText("Review my workspace.", { exact: true })).toBeVisible();
        // Gone once faded, and the field kept the focus (and so a phone its keyboard) throughout.
        await expect(chat.getByText("Let's get to work.")).toHaveCount(0);
        await expect(field).toBeFocused();
        await expect.poll(() => started(page, "exit")).toEqual([{ name: "exit", duration: ms(110), focus: "Message" }]);
        await expect.poll(() => started(page, "enter")).toEqual([{ name: "enter", duration: ms(120), focus: "Message" }]);

        // Away from the message, so its steps fold as the turn ends (WorkPart holds them under the pointer).
        await page.mouse.move(1, 1);
        const working = chat.getByText(/^Working for/);
        await expect(working).toBeVisible();
        await expect(working).toHaveCSS("animation-name", motion === "reduce" ? "none" : "stem-sheen");
        // What is above the work stays where it was as the steps fold under it.
        const sent = chat.getByText("Review my workspace.", { exact: true });
        const before = (await sent.boundingBox())!.y;
        end();
        await expect(chat.getByRole("button", { name: /^Worked for/ })).toHaveAttribute("aria-expanded", "false");
        await expect(chat.getByText("Two agents run the same report.")).toBeVisible();
        await expect.poll(async () => (await started(page, "collapsible-up")).map((s) => s.duration)).toEqual([ms(190)]);
        await expect(chat.getByRole("button", { name: /^lookup/ })).toHaveCount(0);
        baseExpect((await sent.boundingBox())!.y).toBe(before);
        await noViolations(page);
      } finally {
        end();
        await restoreStem();
        if (harnessId) await rpc(page, "harnesses/delete", { id: harnessId }).catch(() => {});
        await model.close();
      }
    });

    test("a confirmed save draws its check once beside Saved", async ({ page }) => {
      await openApp(page);
      const harness = await rpc<{ id: string }>(page, "harnesses/create", {
        type: "cloud",
        name: `Saving model (${motion})`,
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "saving-model",
        systemPrompt: "",
      });
      const agent = await rpc<{ id: string }>(page, "agents/create", { name: `Saver (${motion})`, harnessId: harness.id, systemPrompt: "Short notes." });
      try {
        await page.goto(`/settings/agents/${agent.id}`);
        await hydrated(page);
        await watchAnimations(page);
        const save = page.getByRole("button", { name: "Save" });
        await save.click();
        await expect(save.locator("xpath=..").getByText("Saved", { exact: true })).toBeVisible();
        await expect.poll(async () => (await started(page, "draw")).map((s) => s.duration)).toEqual([ms(170)]);
        // The save's own status: the rest of the agent form is yz-axe.spec.ts's.
        await noViolations(page, "[aria-live='polite']:has([data-draw])");
      } finally {
        await rpc(page, "agents/delete", { id: agent.id }).catch(() => {});
        await rpc(page, "harnesses/delete", { id: harness.id }).catch(() => {});
      }
    });
  });
}
