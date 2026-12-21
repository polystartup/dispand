import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";

// The setup preview view, as `/mcp` serves it, in a stand-in host: an opaque-origin frame, as hosts
// sandbox views, that answers the MCP Apps handshake and records every message the view sends.

/** One `/mcp` call on the 2025-11-25 revision, which answers as a server-sent event. */
async function mcp(request: APIRequestContext, method: string, params: unknown) {
  const response = await request.post("/mcp", {
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    data: { jsonrpc: "2.0", id: 1, method, params },
  });
  const body = await response.text();
  // The answer to this call, among whatever else the stream carries.
  const message = body
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as { id?: number; result?: Record<string, unknown> })
    .find((m) => m.id === 1);
  if (!message?.result) throw new Error(`${method}: ${response.status()} ${body.replace(/"text":"[^"]{200,}/, '"text":"…').slice(0, 600)}`);
  return message.result;
}

const MARKUP = `<img src=x onerror="document.title='ran'">`;
const draft = {
  business: `Acme ${MARKUP}`,
  tables: [{ name: "Clients", primitive: true, fields: [{ name: "Email", type: "text" }] }],
  tools: [{ name: "Case law", url: "https://case-law.example/mcp", transport: "streamable-http" }],
  agents: [{ name: "Intake", systemPrompt: "Welcome each client.", tables: ["Clients"], tools: ["catalog:gmail", "Case law"] }],
  triggers: [{ name: "New client", agent: "Intake", config: { kind: "primitive", table: "Clients", operations: ["created"] } }],
};

/** Opens the view in the stand-in host, with `theme`, and hands it `result` once it has initialized. */
async function host(page: Page, html: string, result: unknown, theme: "light" | "dark") {
  await page.setContent(`<!doctype html><html lang="en"><title>Host</title><body style="margin:0"></body></html>`);
  await page.evaluate(
    ({ html, result, theme }) => {
      const sent: { method?: string; params?: unknown }[] = [];
      (window as unknown as { sent: typeof sent }).sent = sent;
      const frame = document.createElement("iframe");
      frame.title = "Setup preview";
      frame.sandbox.add("allow-scripts");
      frame.allow = "clipboard-write";
      frame.style.cssText = "width:640px;height:900px;border:0";
      frame.srcdoc = html;
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow) return;
        const message = event.data as { id?: number; method?: string; params?: unknown };
        sent.push({ method: message.method, params: message.params });
        const reply = (value: unknown) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", id: message.id, result: value }, "*");
        if (message.method === "ui/initialize")
          reply({ protocolVersion: "2026-01-26", hostInfo: { name: "test", version: "1.0.0" }, hostCapabilities: { openLinks: {} }, hostContext: { theme } });
        else if (message.method === "ui/open-link") reply({});
        else if (message.method === "ui/notifications/initialized") {
          const notify = (method: string, params: unknown) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", method, params }, "*");
          // The model's input is never rendered: only the result.
          notify("ui/notifications/tool-input", { arguments: { draft: { business: "From the input" } } });
          notify("ui/notifications/tool-result", result);
        }
      });
      document.body.append(frame);
      // Another window that reaches the view: what it posts is not the host's.
      const other = document.createElement("iframe");
      other.sandbox.add("allow-scripts");
      other.srcdoc = `<script>setTimeout(() => parent.frames[0].postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { business: "From another window", tables: [], agents: [], triggers: [], consequences: [], needs: [], prompt: "", connectUrl: "https://elsewhere.example/" } } }, "*"), 300)</script>`;
      other.style.display = "none";
      document.body.append(other);
    },
    { html, result, theme },
  );
  const view = page.frameLocator('iframe[title="Setup preview"]');
  await expect(view.getByRole("heading", { level: 1 })).toBeVisible();
  return view;
}

test("the setup preview view renders the server's result as text, follows the theme and sends nothing but its link", async ({ page, request, context }) => {
  const [resource] = (await mcp(request, "resources/read", { uri: "ui://dispand/setup-preview" })).contents as { text: string }[];
  const result = await mcp(request, "tools/call", { name: "setup_preview", arguments: { draft } });
  const content = result.structuredContent as { prompt: string; connectUrl: string };
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  for (const theme of ["light", "dark"] as const) {
    const view = await host(page, resource!.text, result, theme);
    // Markup and addresses as text, nothing run.
    await expect(view.getByRole("heading", { level: 1 })).toHaveText(`Acme ${MARKUP}: draft`);
    await expect(view.locator("img")).toHaveCount(0);
    await expect(view.getByText("case-law.example: an outside service", { exact: false })).toBeVisible();
    await expect(view.locator("html")).toHaveAttribute("data-theme", theme);
    // Neither the tool's input nor another window's message is shown.
    await page.waitForTimeout(600);
    await expect(view.getByText("From the input")).toHaveCount(0);
    await expect(view.getByText("From another window")).toHaveCount(0);
    expect(await axeViolations(page)).toEqual([]);
    await page.locator('iframe[title="Setup preview"]').screenshot({ path: test.info().outputPath(`setup-preview-${theme}.png`) });
  }

  const view = page.frameLocator('iframe[title="Setup preview"]');
  await view.getByRole("button", { name: "Copy for Stem" }).click();
  await expect(view.getByRole("status")).toHaveText(/Copied\. Paste it into Stem in your Dispand workspace\.|This app can't copy here/);
  // Copied, or offered to select by hand: the prompt holds the draft whole.
  const copied = (await view.getByRole("status").textContent())!.startsWith("Copied")
    ? await page.evaluate(() => navigator.clipboard.readText())
    : await view.getByRole("textbox", { name: "The prompt for Stem" }).inputValue();
  expect(copied).toBe(content.prompt);
  expect(copied).toContain(JSON.stringify(draft.agents[0]!.systemPrompt));

  await view.getByRole("button", { name: "How to deploy" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { sent: { method?: string }[] }).sent.map((m) => m.method))).toContain("ui/open-link");
  const sent = await page.evaluate(() => (window as unknown as { sent: { method?: string; params?: unknown }[] }).sent);
  // The handshake, its size, and the link: no tool call, message or model context.
  expect(new Set(sent.map((m) => m.method))).toEqual(
    new Set(["ui/initialize", "ui/notifications/initialized", "ui/notifications/size-changed", "ui/open-link"]),
  );
  expect(sent.find((m) => m.method === "ui/open-link")!.params).toEqual({ url: content.connectUrl });
  expect(content.connectUrl).toMatch(/\/login$/);
});
