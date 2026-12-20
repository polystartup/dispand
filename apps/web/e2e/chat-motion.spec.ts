import { expect as baseExpect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { FakeRunner } from "./fake-runner.ts";
import { rpc, stem } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });

type Started = { name: string; duration: number; classes: string; focus: string | null; inside: boolean };

/** Records each CSS animation that starts on every page this test loads from now on: its keyframes, duration, element's classes, and the focus then. */
async function watchAnimations(page: Page) {
  await page.addInitScript(() => {
    const started: Started[] = [];
    (window as unknown as { started: Started[] }).started = started;
    document.addEventListener(
      "animationstart",
      (event) => {
        const target = event.target as Element;
        // From the style, which outlives an animation already over (reduced motion's 0.01 ms).
        const seconds = getComputedStyle(target).animationDuration;
        started.push({
          name: event.animationName,
          duration: Math.round(Number.parseFloat(seconds) * 100_000) / 100,
          classes: target.getAttribute("class") ?? "",
          // In a chat or a sheet: the shell's own motion (the Inbox count...) is not this spec's.
          inside: !!target.closest("section, [role='region'], [role='dialog']"),
          focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? null,
        });
      },
      true,
    );
  });
}
/** The animations started on elements carrying this class, so other motion of the page doesn't count. */
const started = (page: Page, cls: string) =>
  page.evaluate(
    (cls) =>
      (window as unknown as { started: Started[] }).started
        .filter((s) => s.inside && s.classes.split(/\s+/).includes(cls))
        .map(({ name, duration, focus }) => ({ name, duration, focus })),
    cls,
  );
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function noViolations(page: Page, include?: string) {
  const found = await axeViolations(page, include);
  baseExpect(found.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

// The durations the design asks for, or, with reduced motion, the app's 0.01 ms (tokens.css): the final state at once.
for (const motion of ["no-preference", "reduce"] as const) {
  const ms = (designed: number) => (motion === "reduce" ? 0.01 : designed);

  test.describe(`chat with ${motion} motion`, () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: motion }));

    // The main project's owner and workspace are every spec's: what this one makes, it removes.
    test("a queued message moves in, a quote unfolds, a file settles, an answer folds the question; none replays on load", async ({ page }) => {
      await openApp(page);
      const created = await rpc<{ runnerId: string; pairingCode: string }>(page, "runners/create", { name: `Motion box (${motion})` });
      const local = await FakeRunner.pair(page, created.pairingCode);
      const own = await rpc<{ id: string }>(page, "pages/create", { title: `Motion chat (${motion})` });
      let agentId: string | undefined;
      let harnessId: string | undefined;
      try {
        const harness = await rpc<{ id: string }>(page, "harnesses/create", {
          name: `Motion CLI (${motion})`,
          runnerId: created.runnerId,
          kind: "claude-code",
          permissionMode: "default",
        });
        harnessId = harness.id;
        agentId = (await rpc<{ id: string }>(page, "agents/create", { name: `Mover (${motion})`, harnessId: harness.id, systemPrompt: "" })).id;
        const trigger = await rpc<{ id: string }>(page, "triggers/create", {
          agentId,
          name: "Talk",
          instructions: "",
          config: { kind: "manual", placement: "chat" },
        });
        await rpc(page, "widgets/create", { pageId: own.id, type: "trigger-form", triggerId: trigger.id, title: "Motion chat" });
        await watchAnimations(page);
        await page.goto(`/p/${own.id}`);
        await hydrated(page);
        const chat = page.getByRole("region", { name: "Motion chat" });
        const field = chat.getByRole("textbox", { name: "Message", exact: true });
        // With no quote, its closed wrapper takes no place (and no gap) in the composer.
        await expect
          .poll(() => chat.locator("form [data-state='closed'][hidden]").evaluateAll((els) => els.map((el) => getComputedStyle(el).display)))
          .toEqual(["none"]);
        await field.fill("Plan my week.");
        await field.press("Enter");
        const { start } = await local.waitFor("session.start");
        await local.waitFor("session.send");
        // A turn that runs on: what is sent meanwhile waits in the queue.
        local.emit(start.sessionId, { type: "turn-start", turnId: "turn_motion", interruptible: true });
        local.emit(start.sessionId, { type: "text", delta: "Monday is free." });
        await expect(chat.getByText("Monday is free.", { exact: true })).toBeVisible();

        // 10: sent while the agent works, the message moves into the queue; the field is free at once.
        await field.fill("Keep Friday short.");
        await field.press("Enter");
        const queue = chat.getByRole("list", { name: "Queued messages" });
        await expect(queue.getByText("Keep Friday short.", { exact: true })).toBeVisible();
        await expect(field).toHaveValue("");
        await expect(field).toBeFocused();
        await expect.poll(() => started(page, "duration-240")).toEqual([{ name: "enter", duration: ms(240), focus: "Message" }]);

        // 09: the quote unfolds above the draft, which stays as it was.
        await field.fill("About this:");
        await chat.getByText("Monday is free.", { exact: true }).evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
        });
        await page.getByRole("button", { name: "Quote in reply", exact: true }).click();
        await expect(chat.getByLabel("Quoted text", { exact: true })).toContainText("Monday is free.");
        await expect(field).toHaveValue("About this:");
        await expect
          .poll(async () => (await started(page, "data-[state=open]:duration-205")).map((s) => [s.name, s.duration]))
          .toEqual([["collapsible-down", ms(205)]]);

        // 11: the file settles in; only its upload label folds away once it is ready.
        // Held until its label shows: a tiny file could otherwise be ready before there is a label to fold.
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        await page.route("**/api/rpc/files/hold", async (route) => {
          await held;
          await route.continue();
        });
        const chooser = page.waitForEvent("filechooser");
        await chat.getByRole("button", { name: "Attach a file", exact: true }).click();
        await (await chooser).setFiles({ name: "week.png", mimeType: "image/png", buffer: PNG });
        await expect(chat.getByText("Uploading…")).toBeVisible();
        release();
        await expect(chat.getByRole("button", { name: "Remove this file" })).toBeVisible();
        await expect(chat.getByText("Uploading…")).toHaveCount(0);
        await expect.poll(async () => (await started(page, "duration-175")).map((s) => [s.name, s.duration])).toEqual([["enter", ms(175)]]);
        await expect.poll(async () => (await started(page, "duration-120")).map((s) => [s.name, s.duration])).toEqual([["collapsible-up", ms(120)]]);
        await noViolations(page, "[aria-label='Motion chat'] form");

        // 08: confirmed, the choices fold into the "You answered" line.
        local.emit(start.sessionId, {
          type: "question",
          questionId: `aq_motion_${motion}`,
          payload: {
            kind: "choice",
            questions: [{ question: "Which day?", header: "Day", options: [{ label: "Friday" }, { label: "Monday" }], multiSelect: false }],
          },
        });
        await chat.getByRole("radio", { name: /Friday/ }).click();
        await chat.getByRole("button", { name: "Send answer" }).click();
        await expect(chat.getByText("You answered Friday")).toBeVisible();
        await expect(chat.getByRole("radio", { name: /Friday/ })).toHaveCount(0);
        await expect.poll(async () => (await started(page, "duration-210")).map((s) => [s.name, s.duration])).toEqual([["collapsible-up", ms(210)]]);
        await expect.poll(async () => (await started(page, "duration-150")).map((s) => [s.name, s.duration])).toEqual([["enter", ms(150)]]);

        // A load shows each as it is: nothing moves in, unfolds or folds again.
        await page.reload();
        await hydrated(page);
        await expect(chat.getByText("You answered Friday")).toBeVisible();
        await expect(chat.getByRole("list", { name: "Queued messages" }).getByText("Keep Friday short.", { exact: true })).toBeVisible();
        await page.waitForTimeout(500);
        for (const cls of ["duration-240", "data-[state=open]:duration-205", "duration-175", "duration-120", "duration-210", "duration-150"])
          baseExpect(await started(page, cls), cls).toEqual([]);
      } finally {
        local.close();
        if (agentId) await rpc(page, "agents/delete", { id: agentId }).catch(() => {});
        if (harnessId) await rpc(page, "harnesses/delete", { id: harnessId }).catch(() => {});
        await rpc(page, "runners/revoke", { runnerId: created.runnerId }).catch(() => {});
        await rpc(page, "pages/delete", { id: own.id }).catch(() => {});
      }
    });

    test("a phone's conversation settings slide to a picker and back within the sheet, the focus following", async ({ page }) => {
      await openApp(page);
      await stem(page);
      await watchAnimations(page);
      await openApp(page);
      await page.getByRole("button", { name: "Stem settings" }).click();
      const sheet = page.getByRole("dialog");
      const row = sheet.getByRole("button", { name: /^Model/ });
      await expect(row).toBeVisible();
      // The sheet opens on its summary as it is.
      baseExpect(await started(page, "duration-220")).toEqual([]);
      await row.click();
      await expect(sheet.getByRole("button", { name: "Back" })).toBeFocused();
      await expect.poll(() => started(page, "duration-220")).toEqual([{ name: "enter", duration: ms(220), focus: "Back" }]);
      await noViolations(page, "[role='dialog']");
      await sheet.getByRole("button", { name: "Back" }).click();
      await expect(row).toBeFocused();
      await expect.poll(async () => (await started(page, "duration-180")).map((s) => [s.name, s.duration])).toEqual([["enter", ms(180)]]);
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
    });
  });
}
