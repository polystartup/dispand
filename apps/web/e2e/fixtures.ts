import { expect, type Page } from "@playwright/test";

/** Calls an API procedure as the page's owner. */
export async function rpc<T>(page: Page, path: string, input?: unknown, headers?: Record<string, string>): Promise<T> {
  // maxRetries retries only ECONNRESET: a reused keep-alive socket the server closed while idle.
  const res = await page.request.post(`/api/rpc/${path}`, {
    maxRetries: 1,
    headers: { "x-csrf-token": "orpc", ...headers },
    data: input === undefined ? {} : { json: input },
  });
  expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { json: T }).json;
}

/** Marks gone the runners other specs left, whose sessions would keep a move waiting. */
export async function leftRunnersGone(page: Page): Promise<void> {
  const [scope] = await rpc<{ organizationId: string; workspaceId: string }[]>(page, "workspace/managed");
  const { organizationId, workspaceId } = scope!;
  // An organization's procedures are told which one, as the page tells them.
  const headers = { "dispand-organization": organizationId, "dispand-workspace": workspaceId };
  const { atWork } = await rpc<{ atWork: { kind: string; runnerId: string }[] }>(page, "organization/workLeft", { workspaceId }, headers);
  for (const { kind, runnerId } of atWork) if (kind === "runner") await rpc(page, "organization/markRunnerGone", { workspaceId, runnerId }, headers);
}

/** Calls one of the Job's tools on its endpoint, as its CLI session would, with the Job's token. */
export async function jobTool<T>(page: Page, token: string, name: string, args: unknown): Promise<T> {
  const res = await page.request.post("/mcp/job", {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.ok(), `${name}: ${res.status()}`).toBe(true);
  const body = await res.text();
  // A JSON body, or one server-sent event.
  const json = body.trimStart().startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice(6);
  const result = (JSON.parse(json) as { result: { content: { text: string }[]; isError?: boolean } }).result;
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as T;
}

/**
 * The agent "Writer", for a spec that needs an agent to pick: the one that is there, or a new one on a
 * cloud harness nothing is asked of, so the spec doesn't wait for settings.spec.ts to have made it.
 */
export async function writer(page: Page) {
  const found = (await rpc<{ id: string; name: string; harnessId: string }[]>(page, "agents/list")).find((a) => a.name === "Writer");
  if (found) return found;
  const harness = await rpc<{ id: string }>(page, "harnesses/create", {
    type: "cloud",
    name: "Writer's model",
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "writer-model",
    systemPrompt: "",
  });
  const agent = await rpc<{ id: string; name: string; harnessId: string }>(page, "agents/create", {
    name: "Writer",
    harnessId: harness.id,
    systemPrompt: "You write short, clear notes.",
  });
  return agent;
}

/** Stem, started on that harness (Writer's by default) when it isn't yet: the app opens on its chat from then on, and its platform skill is there. */
export async function stem(page: Page, harnessId?: string) {
  await rpc(page, "agents/ensureAssistant", { harnessId: harnessId ?? (await writer(page)).harnessId });
}

/** The ids of the questions waiting in the Inbox: what the Inbox badge counts (`questions/count`) besides failures. */
export async function pendingIds(page: Page) {
  return (await rpc<{ id: string }[]>(page, "questions/list", { status: "pending" })).map((q) => q.id);
}

/**
 * The Inbox badge shows what `questions/count` says (no visible badge is 0), both read in the same poll:
 * exact whatever other specs left waiting, which end while a spec runs, so a count read earlier would drift.
 */
export async function expectBadgeMatchesCount(page: Page, timeout?: number) {
  const badge = page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .getByTestId("pending-badge");
  await expect
    .poll(
      async () => {
        const { count } = await rpc<{ count: number }>(page, "questions/count");
        const shown = (await badge.isVisible()) ? await badge.innerText() : "0";
        return shown === (count > 99 ? "99+" : String(count)) ? "agree" : `badge ${shown}, count ${count}`;
      },
      { timeout },
    )
    .toBe("agree");
}

/** A line `height` tall lands under the messages of the thread holding `el`, as the conversation's cost does at a turn's end. */
export function landsBelow(el: Element, height: number) {
  const line = Object.assign(document.createElement("p"), { textContent: "A line that landed." });
  line.style.height = `${height}px`;
  el.closest("[role=list]")!.after(line);
}

/** Takes the message holding `el` out of its conversation and puts it back where it was, as a re-ordered list does. */
export function putBack(el: Element) {
  const message = el.closest("[data-message-id]")!;
  message.parentElement!.insertBefore(message, message.nextSibling);
}
