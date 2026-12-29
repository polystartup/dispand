import { expect as baseExpect, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";
import { startFakeModel } from "@dispand/fakes/model";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp, signIn } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });
const colleague = { name: "Bea", email: "bea@example.test", password: "bea's own password" };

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
    // Nor does anything list it, or find it by its words.
    const theirs = bea.getByRole("region", { name: "Conversations", exact: true }).getByRole("link", { name: /Write to the paper supplier/ });
    const found = bea.getByRole("option", { name: /Write to the paper supplier/ });
    const search = async (words: string) => {
      await bea.getByRole("button", { name: "Search workspace" }).click();
      await bea.getByRole("combobox").fill(words);
    };
    await search("paper supplier");
    await expect(bea.getByText("No matches for “paper supplier”.")).toBeVisible();
    await bea.keyboard.press("Escape");
    await expect(theirs).toHaveCount(0);

    await page.getByRole("button", { name: "Private. Choose who can read this conversation" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Share with the workspace" }).click();
    await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible();
    expect(await axeViolations(page)).toEqual([]);
    await page.keyboard.press("Escape");

    // Shared, a colleague finds it without its address: in the sidebar, and in the search by its words, with its person's name.
    await bea.reload();
    await hydrated(bea);
    // Those others share are a choice of the menu above the list, kept on the colleague's device.
    await bea.getByRole("region", { name: "Conversations", exact: true }).getByRole("button", { name: "Show conversations of: Yours", exact: true }).click();
    await bea.getByRole("listbox", { name: "Show conversations of" }).getByRole("option", { name: "Shared by others", exact: true }).click();
    await expect(theirs).toContainText(/Quill · \S/);
    await search("paper supplier");
    await expect(found).toContainText(/Quill · \S/);
    await bea.screenshot({ path: test.info().outputPath("shared-conversation-found.png"), animations: "disabled" });
    await bea.keyboard.press("Escape");
    await theirs.click();
    await expect.poll(() => new URL(bea.url()).searchParams.get("run")).toBe(run);
    await expect(bea.getByText("Here is a first draft.", { exact: true })).toBeVisible();
    await expect(bea.getByText(/^Shared by (?!others)/)).toBeVisible();
    await expect(bea.getByRole("textbox", { name: "Message", exact: true })).toBeDisabled();
    await expect(bea.getByText(/^Only .* can send messages in this conversation\.$/)).toBeVisible();
    expect(await axeViolations(bea)).toEqual([]);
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
    await bea.reload();
    await expect(closed).toBeVisible();
    await expect(bea.getByText(/first draft|paper supplier|firm date/)).toHaveCount(0);
  } finally {
    await elsewhere.close();
    if (agentId) await rpc(page, "agents/delete", { id: agentId });
    const people = await rpc<{ id: string; name: string }[]>(page, "agents/people");
    await rpc(page, "workspace/removePerson", { ...scope, userId: people.find((person) => person.name === name)!.id });
    await model.close();
  }
});
