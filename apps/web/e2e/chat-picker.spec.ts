import { expect, test } from "@playwright/test";
import { FakeRunner } from "./fake-runner.ts";
import { rpc, stem } from "./fixtures.ts";

test("search the chat picker on desktop and phone without changing agent defaults", async ({ page }, testInfo) => {
  await page.goto("/assistant");
  const runner = await rpc<{ pairingCode: string; runnerId: string }>(page, "runners/create", { name: "Picker workstation" });
  const paired = await FakeRunner.pair(page, runner.pairingCode);
  try {
    const cli = await rpc<{ id: string }>(page, "harnesses/create", {
      name: "Claude Code",
      kind: "claude-code",
      runnerId: runner.runnerId,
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
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/assistant?agent=" + writer.id + "&run=new");
      const trigger = page.getByRole("button", { name: /Picker writer settings/ });
      await trigger.click();
      const picker = page.getByRole("dialog");
      for (const [heading, search] of [
        ["Agents", "Search agents"],
        ["Harness", "Search harnesses"],
        ["Models", "Search models"],
        ["Reasoning", "Search reasoning"],
      ] as const) {
        const button = picker.getByRole("button", { name: search, exact: true });
        await button.getByText(heading, { exact: true }).click();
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
      await page.screenshot({ path: testInfo.outputPath("combined-picker-" + width + ".png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(picker).toBeHidden();
    }
    const saved = await rpc<{ model: string; effort?: string }>(page, "agents/get", { id: writer.id });
    expect(saved.model).toBe("sonnet");
    expect(saved.effort).toBeUndefined();
  } finally {
    paired.close();
  }
});
