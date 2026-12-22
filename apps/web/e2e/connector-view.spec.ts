import { viewHtml } from "@dispand/domain";
import { expect, type Page, test } from "@playwright/test";
import { axeViolations } from "./axe.ts";

// The MCP Apps views' shell in a stand-in host: an opaque-origin frame, as hosts sandbox views, that
// answers the MCP Apps handshake and records every message the view sends. A test view renders a
// result's title, lines and link through the shell.

const TEST_VIEW = `function render(result, el) {
  const v = result && result.structuredContent;
  if (!v || typeof v.title !== "string" || !Array.isArray(v.lines)) return null;
  const card = el("section", undefined, "box");
  card.append(el("h1", v.title), ...v.lines.map((line) => el("p", line)));
  const open = el("button", "Open in Dispand", "primary");
  open.type = "button";
  open.addEventListener("click", () => el.openLink(v.link));
  const actions = el("div", undefined, "actions");
  actions.append(open);
  card.append(actions);
  return card;
}`;

const MARKUP = `<img src=x onerror="document.title='ran'">`;
const LINK = "https://dispand.test/inbox?a=<b>";
const result = { content: [{ type: "text", text: "A card" }], structuredContent: { title: `Card ${MARKUP}`, lines: [`Visit ${LINK}`], link: LINK } };

type Sent = { method?: string; params?: unknown };

/** Opens the view in the stand-in host, with `theme`, and hands it `result` once it has initialized. */
async function host(page: Page, theme: "light" | "dark") {
  await page.setContent(`<!doctype html><html lang="en"><title>Host</title><body style="margin:0"></body></html>`);
  await page.evaluate(
    ({ html, result, theme }) => {
      const sent: { method?: string; params?: unknown }[] = [];
      (window as unknown as { sent: typeof sent }).sent = sent;
      const frame = document.createElement("iframe");
      frame.title = "Dispand view";
      frame.sandbox.add("allow-scripts");
      frame.style.cssText = "width:640px;height:420px;border:0";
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
          notify("ui/notifications/tool-input", { arguments: { title: "From the input" } });
          notify("ui/notifications/tool-result", result);
        }
      });
      document.body.append(frame);
      // Another window that reaches the view: what it posts is not the host's.
      const other = document.createElement("iframe");
      other.sandbox.add("allow-scripts");
      other.srcdoc = `<script>setTimeout(() => parent.frames[0].postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { title: "From another window", lines: [], link: "https://elsewhere.example/" } } }, "*"), 300)</script>`;
      other.style.display = "none";
      document.body.append(other);
    },
    { html: viewHtml("Dispand test view", TEST_VIEW), result, theme },
  );
  const view = page.frameLocator('iframe[title="Dispand view"]');
  await expect(view.getByRole("heading", { level: 1 })).toBeVisible();
  return view;
}

const sentOf = (page: Page) => page.evaluate(() => (window as unknown as { sent: Sent[] }).sent);

test("a view renders only the host's result, as text, follows the theme and sends nothing but its link", async ({ page }) => {
  for (const theme of ["light", "dark"] as const) {
    const view = await host(page, theme);
    // Markup and addresses as text, nothing run.
    await expect(view.getByRole("heading", { level: 1 })).toHaveText(`Card ${MARKUP}`);
    await expect(view.getByText(`Visit ${LINK}`)).toBeVisible();
    await expect(view.locator("img")).toHaveCount(0);
    await expect(view.locator("html")).toHaveAttribute("data-theme", theme);
    // Neither the tool's input nor another window's message is shown.
    await page.waitForTimeout(600);
    await expect(view.getByText("From the input")).toHaveCount(0);
    await expect(view.getByText("From another window")).toHaveCount(0);
    expect(await axeViolations(page)).toEqual([]);
    await page.locator('iframe[title="Dispand view"]').screenshot({ path: test.info().outputPath(`connector-view-${theme}.png`) });
  }

  const view = page.frameLocator('iframe[title="Dispand view"]');
  await view.getByRole("button", { name: "Open in Dispand" }).click();
  await expect.poll(async () => (await sentOf(page)).map((m) => m.method)).toContain("ui/open-link");
  const sent = await sentOf(page);
  // The handshake, its size, and the link: no tool call, message or model context.
  expect(new Set(sent.map((m) => m.method))).toEqual(
    new Set(["ui/initialize", "ui/notifications/initialized", "ui/notifications/size-changed", "ui/open-link"]),
  );
  expect(sent.find((m) => m.method === "ui/open-link")!.params).toEqual({ url: LINK });
  // The app declared no capability: no tools, no model context.
  expect((sent.find((m) => m.method === "ui/initialize")!.params as { appCapabilities?: unknown }).appCapabilities ?? {}).toEqual({});
});
