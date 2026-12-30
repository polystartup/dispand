import { expect, type Locator, type Page, test } from "@playwright/test";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp } from "./session.ts";

const PHONE = { width: 390, height: 844 };

/** A part of the page in light, at the desktop's width and a phone's, for the pull request. */
async function shoot(page: Page, name: string, part: Locator) {
  await page.emulateMedia({ colorScheme: "light" });
  const wide = page.viewportSize()!;
  await part.screenshot({ path: test.info().outputPath(`${name}-light.png`), animations: "disabled" });
  await page.setViewportSize(PHONE);
  await part.screenshot({ path: test.info().outputPath(`${name}-phone.png`), animations: "disabled" });
  await page.setViewportSize(wide);
}

// Its own agent, deleted at the end: the main project's other specs share the workspace. Named to run after the specs that
// expect a workspace with no model yet: a first model becomes Stem's, and stays.
test("a private agent opened to a list says what the list will read first, then opens to it alone", async ({ page }) => {
  await openApp(page);
  const [existing] = await rpc<{ id: string }[]>(page, "harnesses/list");
  const harness =
    existing ??
    (await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Custom agent model",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "custom-agent-model",
      systemPrompt: "",
    }));
  const agent = await rpc<{ id: string }>(page, "agents/create", { name: "Ledger", harnessId: harness.id, systemPrompt: "", access: "private" });
  try {
    await page.goto(`/settings/agents/${agent.id}`);
    await hydrated(page);
    await page.getByRole("button", { name: "Change" }).click();
    const dialog = page.getByRole("dialog", { name: "Who has access to Ledger" });
    await dialog.getByRole("radio", { name: /^Custom/ }).check();
    const add = dialog.getByRole("combobox", { name: "Add a person or a team" });
    await add.fill("Members");
    await dialog.getByRole("option", { name: "Members" }).click();
    await expect(dialog.getByText(/^The people on its list will see its instructions, skills and tools and can use it/)).toBeVisible();
    await shoot(page, "agent-custom-dialog", dialog);
    await dialog.getByRole("button", { name: "Save access" }).click();
    await expect(dialog).toBeHidden();
    const [row] = (await rpc<{ id: string; access: string }[]>(page, "agents/list")).filter((a) => a.id === agent.id);
    expect(row?.access).toBe("custom");
  } finally {
    await rpc(page, "agents/delete", { id: agent.id });
  }
});
