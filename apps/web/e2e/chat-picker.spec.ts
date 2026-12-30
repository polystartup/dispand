import { expect, test, type Locator } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { rpc, stem } from "./fixtures.ts";

test("the chat picker on desktop and phone, without changing agent defaults", async ({ page }, testInfo) => {
  await page.goto("/assistant");
  const paired = await FakeRunner.pair(page, "Picker workstation");
  const shoot = (name: string) => page.screenshot({ path: testInfo.outputPath(name + ".png"), animations: "disabled" });
  const tall = async (target: Locator) => expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  try {
    const cli = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Claude Code",
      kind: "claude-code",
      runnerId: paired.runnerId,
      permissionMode: "default",
    });
    const writer = await rpc<{ id: string }>(page, "agents/create", {
      name: "Picker writer",
      harnessId: cli.id,
      systemPrompt: "Write clearly.",
      model: "sonnet",
    });
    await rpc(page, "triggers/create", { agentId: writer.id, name: "Direct chat", config: { kind: "manual", placement: "chat" } });
    await stem(page, cli.id);
    const trigger = page.getByRole("button", { name: /Picker writer settings/ });
    const picker = page.getByRole("dialog");
    const openChat = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.goto("/assistant?agent=" + writer.id + "&run=new");
      await trigger.click();
    };

    await openChat(1280, 844);
    for (const [heading, search] of [
      ["Agents", "Search agents"],
      ["Harness", "Search harnesses"],
      ["Models", "Search models"],
      ["Reasoning", "Search reasoning"],
    ] as const) {
      const button = picker.getByRole("button", { name: heading, exact: true });
      await button.click();
      const field = picker.getByRole("textbox", { name: search, exact: true });
      await expect(field).toBeFocused();
      await field.fill("missing-alternative");
      await expect(picker.getByRole("status").filter({ hasText: "No matches." })).toBeVisible();
      await field.press("Escape");
      await expect(button).toBeFocused();
    }
    await picker.getByRole("button", { name: "Medium", exact: true }).click();
    await expect(trigger).toContainText("Medium");
    await expect(picker).toBeInViewport({ ratio: 0.99 });
    await shoot("combined-picker-1280");
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    for (const [width, height] of [
      [360, 780],
      [430, 932],
    ] as const) {
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await openChat(width, height);
        await expect(picker).toBeInViewport({ ratio: 0.99 });
        const model = picker.getByRole("button", { name: /^Model / });
        for (const name of [/^Agent Picker writer$/, /^Harness Claude Code$/, /^Model /, /^Reasoning /]) await tall(picker.getByRole("button", { name }));
        await expect(picker.getByText("Agent default")).toBeVisible();
        await shoot(`sheet-summary-${width}-${colorScheme}`);
        await model.click();
        await expect(picker.getByRole("button", { name: "Back" })).toBeFocused();
        await tall(picker.getByRole("button", { name: "Back" }));
        await tall(picker.getByRole("button", { name: "Done" }));
        await tall(picker.getByRole("button", { pressed: true }));
        await shoot(`sheet-model-${width}-${colorScheme}`);
        await page.keyboard.press("Escape");
        await expect(model).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(picker).toBeHidden();
        await expect(trigger).toBeFocused();
      }
    }

    // A tap on the button while the sheet is still sliding away opens it again, and it stays open.
    await openChat(430, 932);
    await page.keyboard.press("Escape");
    // Held near the end of its slide: the closing sheet and its overlay, which leaves with it, stay on the page.
    const held = await page.evaluate(() =>
      [...document.querySelectorAll("[data-slot=sheet-content], [data-slot=sheet-overlay]")].flatMap((el) =>
        el.getAnimations().map((animation) => {
          const duration = Number(animation.effect!.getComputedTiming().duration);
          animation.pause();
          animation.currentTime = duration * 0.95;
          return duration;
        }),
      ),
    );
    expect(held).toHaveLength(2);
    expect(held[0]).toBe(held[1]);
    const box = (await page.locator("button", { hasText: "Picker writer settings" }).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() =>
      Promise.allSettled(
        document
          .getAnimations()
          .flatMap((animation) =>
            animation.playState === "running" && Number.isFinite(animation.effect!.getComputedTiming().endTime) ? [animation.finished] : [],
          ),
      ),
    );
    await expect(picker).toHaveAttribute("data-state", "open");
    // Above its overlay: its rows take presses.
    await picker.getByRole("button", { name: /^Agent / }).click();
    await expect(picker.getByRole("searchbox", { name: "Search agents" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    // Short, as with a keyboard open: the search field and the list stay on screen.
    await openChat(360, 360);
    await picker.getByRole("button", { name: /^Reasoning / }).click();
    await picker.getByRole("button", { name: "Medium", exact: true }).click();
    await expect(picker.getByRole("button", { name: "Reasoning Medium" })).toBeFocused();
    await expect(picker.getByText("This conversation")).toBeVisible();
    // The sheet hides the page from roles: the button is read once it closes.
    await page.keyboard.press("Escape");
    await expect(trigger).toContainText("Medium");
    await trigger.click();
    await picker.getByRole("button", { name: /^Agent / }).click();
    await expect(picker.getByRole("searchbox", { name: "Search agents" })).toBeInViewport({ ratio: 1 });
    await expect(picker).toBeInViewport({ ratio: 0.99 });
    await shoot("sheet-agents-short");
    await picker.getByRole("button", { name: "Stem", exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(page.getByRole("button", { name: /Stem settings/ })).toBeFocused();

    const saved = await rpc<{ model: string; effort?: string }>(page, "agents/get", { id: writer.id });
    expect(saved.model).toBe("sonnet");
    expect(saved.effort).toBeUndefined();
  } finally {
    paired.close();
  }
});
