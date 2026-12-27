import { expect as baseExpect, test } from "@playwright/test";
import { startFakeModel } from "@dispand/fakes/model";
import { startFakeAuthServer } from "../../../packages/domain/src/tools/test-auth-server.ts";
import { startFakeMcp } from "../../../packages/domain/src/tools/test-server.ts";
import { axeViolations } from "./axe.ts";
import { rpc } from "./fixtures.ts";
import { hydrated } from "./hydrated.ts";
import { openApp, signIn } from "./session.ts";

const expect = baseExpect.configure({ timeout: 20_000 });
const colleague = { name: "Cleo", email: "cleo@example.test", password: "cleo's own password" };

// "Post", an MCP server that signs in with OAuth, stands for Gmail, whose own server no test may call.
test("a person connects a private account, allows their agent once in their chat, and a colleague never sees that account", async ({
  page,
  browser,
  baseURL,
}) => {
  await openApp(page);
  const as = await startFakeAuthServer({ registration: true });
  const search = { name: "search", description: "Searches the mail", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
  const mcp = await startFakeMcp(
    [{ ...search, call: () => ({ content: [{ type: "text", text: "One letter from the paper supplier" }] }) }],
    "streamable-http",
    {
      oauth: { authorizationServer: as.url, accepts: (token: string) => as.accepts(token) },
    },
  );
  const model = await startFakeModel("post-model");
  const [scope] = await rpc<{ workspaceId: string; organizationId: string }[]>(page, "workspace/managed");
  const { token } = await rpc<{ token: string }>(page, "workspace/invite", { ...scope, email: colleague.email, role: "member" });
  const joined = await page.request.post("/api/rpc/workspace/registerInvitation", {
    headers: { "x-csrf-token": "orpc" },
    data: { json: { token, ...colleague } },
  });
  expect(joined.ok(), `registerInvitation: ${joined.status()}`).toBe(true);
  const elsewhere = await browser.newContext({ baseURL: baseURL!, storageState: { cookies: [], origins: [] } });
  const cleo = await elsewhere.newPage();
  let agentId: string | undefined;
  try {
    const shared = await rpc<{ id: string }>(page, "tools/create", {
      name: "Post",
      url: mcp.url,
      transport: "streamable-http",
      headers: {},
      auth: "oauth",
    });

    // Never connected: Connect asks whose account it is, then leaves for the server's sign-in, which comes back to the tool.
    await page.goto(`/settings/tools?tool=${shared.id}`);
    await hydrated(page);
    const sheet = page.getByRole("dialog", { name: "Post" });
    await sheet.getByRole("region", { name: "Sign-in" }).getByRole("button", { name: "Connect" }).click();
    const asks = page.getByRole("dialog", { name: "Connect Post" });
    await asks.getByRole("radio", { name: /Private: only for your own work/ }).check();
    expect(await axeViolations(page)).toEqual([]);
    await asks.getByRole("button", { name: "Connect" }).click();
    const own = page.getByRole("dialog", { name: "Post (private)" });
    const yours = own.getByRole("group", { name: "Your account" });
    await expect(yours.getByText("Connected", { exact: true })).toBeVisible();
    await own.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByRole("button", { name: "Refresh with my account" }).click();
    await expect(own.getByRole("heading", { name: "Actions (1)" })).toBeVisible();

    const tools = await rpc<{ id: string; name: string; signInMode: string }[]>(page, "tools/list");
    const privateTool = tools.find((t) => t.name === "Post (private)")!;
    expect(privateTool.signInMode).toBe("private");
    const harness = await rpc<{ id: string }>(page, "harnesses/create", {
      type: "cloud",
      name: "Post's model",
      kind: "openai-compatible",
      baseUrl: model.baseUrl,
      model: "post-model",
      systemPrompt: "",
    });
    agentId = (await rpc<{ id: string }>(page, "agents/create", { name: "Post clerk", harnessId: harness.id, systemPrompt: "", toolIds: [privateTool.id] })).id;

    // The agent's first call with it asks once, in the chat; the next one doesn't.
    const call = { name: "Post_private_search", args: {} };
    model.script(
      () => ({ call }),
      () => ({ call }),
      (messages) => ({ text: `Found: ${messages.filter((m) => m.role === "tool" && m.content?.includes("paper supplier")).length} answers` }),
    );
    await page.goto(`/assistant?agent=${agentId}`);
    await hydrated(page);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Any letter?");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText(/· search · with your account$/)).toBeVisible();
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(page.getByText("Found: 2 answers", { exact: true })).toBeVisible();
    await expect(page.getByText(/· search · with your account$/)).toHaveCount(0);

    // Before they share it, the chat says what it used.
    await page.getByRole("button", { name: "Private. Choose who can read this conversation" }).click();
    await expect(page.getByText("This chat used your private Post account.", { exact: false })).toBeVisible();
    await page.keyboard.press("Escape");

    // A colleague's page of the tool shows nothing of it: neither the account, nor who connected.
    await signIn(cleo, colleague);
    await cleo.goto(`/settings/tools?tool=${shared.id}`);
    await hydrated(cleo);
    const theirs = cleo.getByRole("dialog", { name: "Post" });
    await expect(theirs.getByRole("group", { name: "Your account" }).getByText("Not connected", { exact: true })).toBeVisible();
    await expect(theirs.getByRole("list", { name: "Accounts" }).getByRole("listitem")).toHaveCount(1);
    await expect(theirs.getByRole("heading", { name: "Who connected" })).toHaveCount(0);
    await expect(theirs.getByRole("heading", { name: "Agents allowed to use it" })).toHaveCount(0);

    // Disconnected, its own page says so at once.
    await page.goto(`/settings/tools?tool=${privateTool.id}`);
    await hydrated(page);
    await expect(yours.getByText("Post clerk", { exact: true })).toBeVisible();
    await yours.getByRole("button", { name: "Disconnect my account" }).click();
    await expect(yours.getByText("Not connected", { exact: true })).toBeVisible();
    await expect(yours.getByRole("button", { name: "Disconnect my account" })).toHaveCount(0);
  } finally {
    await elsewhere.close();
    if (agentId) await rpc(page, "agents/delete", { id: agentId });
    for (const tool of (await rpc<{ id: string; name: string }[]>(page, "tools/list")).filter((t) => /^Post\b/.test(t.name)))
      await rpc(page, "tools/delete", { id: tool.id });
    const people = await rpc<{ id: string; name: string }[]>(page, "agents/people");
    await rpc(page, "workspace/removePerson", { ...scope, userId: people.find((person) => person.name === colleague.name)!.id });
    await Promise.all([model.close(), mcp.close(), as.close()]);
  }
});
