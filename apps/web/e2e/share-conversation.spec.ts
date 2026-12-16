import AxeBuilder from "@axe-core/playwright";
import { expect as baseExpect, test } from "@playwright/test";
import { startFakeModel } from "./fake-model.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp, signIn } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const colleague = { name: "Bea", email: "bea@example.test", password: "a-colleague-password" };

// Two people, each on a browser of their own, on one conversation: what it removes at the end is all it made.
test("a conversation opens to a colleague once its person shares it, live and to read only, and closes when they stop", async ({ page, browser, baseURL }) => {
  await openApp(page);
  const model = await startFakeModel("share-model");
  const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: colleague.email, role: "member" });
  const { email, name, password } = colleague;
  const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { token, email, name, password } },
  });
  expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
  const elsewhere = await browser.newContext({ baseURL: baseURL!, storageState: { cookies: [], origins: [] } });
  const bea = await elsewhere.newPage();
  let agentId: string | undefined;
  try {
    await signIn(bea, colleague);
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Shared model",
      kind: "openai-compatible",
      baseUrl: model.baseUrl,
      model: "share-model",
      systemPrompt: "",
    });
    agentId = (await rpc<{ id: string }>(page, "agents/create", { name: "Quill", harnessId: harness.id, systemPrompt: "" })).id;

    await page.goto(`/assistant?agent=${agentId}`);
    await hydrated(page);
    model.script(() => ({ text: "Here is a first draft." }));
    const field = page.getByRole("textbox", { name: "Message", exact: true });
    await field.fill("Write to the paper supplier");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Here is a first draft.", { exact: true })).toBeVisible();
    const run = new URL(page.url()).searchParams.get("run")!;
    const link = `/assistant?run=${run}&w=${scope!.workspaceId}`;

    // Private: its address opens nothing of it.
    const closed = bea.getByText("This conversation isn't available.", { exact: false });
    await bea.goto(link);
    await expect(closed).toBeVisible();

    await page.getByRole("button", { name: "Private. Choose who can read this conversation" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Share with the workspace" }).click();
    await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible();
    expect((await new AxeBuilder({ page }).withTags(WCAG).analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");

    await bea.goto(link);
    await expect(bea.getByText("Here is a first draft.", { exact: true })).toBeVisible();
    await expect(bea.getByText(/^Shared by (?!others)/)).toBeVisible();
    await expect(bea.getByRole("textbox", { name: "Message", exact: true })).toBeDisabled();
    await expect(bea.getByText(/^Only .* can send messages in this conversation\.$/)).toBeVisible();
    expect((await new AxeBuilder({ page: bea }).withTags(WCAG).analyze()).violations).toEqual([]);
    await bea.screenshot({ path: test.info().outputPath("shared-conversation-colleague.png"), animations: "disabled" });

    // What follows shows on the colleague's page as it comes.
    model.script(() => ({ text: "Now with a firm date." }));
    await field.fill("Ask for a date");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(bea.getByText("Now with a firm date.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Shared with the workspace. Choose who can read this conversation" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop sharing" }).click();
    await expect(closed).toBeVisible();
    await expect(closed).toBeFocused();
    await expect(bea.getByText(/first draft|paper supplier|firm date/)).toHaveCount(0);
  } finally {
    await elsewhere.close();
    if (agentId) await rpc(page, "agents/delete", { id: agentId });
    const people = await rpc<{ id: string; name: string }[]>(page, "agents/people");
    await rpc(page, "workspace/removePerson", { ...scope, userId: people.find((person) => person.name === name)!.id });
    await model.close();
  }
});
