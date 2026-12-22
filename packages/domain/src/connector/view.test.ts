import { expect, test } from "vitest";
import { memoryRateLimits } from "./limits.ts";
import { claudeViewDomain, viewHtml, viewResource } from "./view.ts";

const app = { rateLimits: memoryRateLimits(), appUrl: "https://dispand.test" };

test("a view's resource lists no connect, resource, frame or base domain, and the origin Claude gives the install's /mcp", () => {
  const resource = viewResource(app, "ui://dispand/test", viewHtml("Test", ""));
  expect(resource.mimeType).toBe("text/html;profile=mcp-app");
  expect(resource._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] });
  expect(resource._meta.ui.domain).toBe(claudeViewDomain("https://dispand.test/mcp"));
  expect(resource._meta.ui.domain).toMatch(/^[0-9a-f]{32}\.claudemcpcontent\.com$/);
});

test("a view's page loads nothing: the client and the scripts are inline, the title is text", () => {
  const html = viewHtml(`<b>"x"</b>`, "function render() { return null; }");
  expect(html).toContain("<title>&#60;b&#62;&#34;x&#34;&#60;/b&#62;</title>");
  expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
  expect(html).not.toMatch(/<link\b/i);
  expect(html).not.toMatch(/\bimport\s*\(|^\s*import\s/m);
  expect(html).toContain("const App=");
  expect(html).toContain("function render() { return null; }");
  // The shell never forwards the tool's input, writes to the model's context or sends it a message.
  for (const call of ["ontoolinput", "updateModelContext", "sendMessage", "callServerTool"])
    expect(html.split("</script>").at(-2)!.split("const App=")[1]).not.toContain(`app.${call}`);
});
