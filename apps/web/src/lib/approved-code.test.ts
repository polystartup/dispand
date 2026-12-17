// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { createWidget } from "generative-frame";
import { expect, test, vi } from "vitest";
import { approvedOnly, FRAME_SCRIPT } from "./approved-code.ts";

test("only the approved scripts get the nonce the frame's policy asks for, a new one for each frame", () => {
  const page = '<style>p { color: red }</style><p onclick="go()">Refunds</p><script>go()</script><svg><script>draw()</script></svg>';
  const { code, csp } = approvedOnly(page);
  const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
  expect([...code.matchAll(/<script[^>]*>/gi)].map(String)).toEqual([`<script nonce="${nonce}">`, `<script nonce="${nonce}">`]);
  // Nothing else lets a script run: no inline ones, no eval, no host.
  expect(/script-src ([^;]+)/.exec(csp)![1]).toBe(`'nonce-${nonce}' '${FRAME_SCRIPT}'`);
  expect(csp).toContain("default-src 'none'");
  expect(approvedOnly(page).csp).not.toBe(csp);
});

test("a nonce in the agent's own code is replaced, not trusted", () => {
  const { code } = approvedOnly('<script nonce="known">go()</script>');
  expect(code).not.toContain("known");
});

test("a script loaded from an address gets no nonce: nobody approved what it holds", () => {
  const { code } = approvedOnly('<script nonce="known" src="/a.js"></script><svg><script href="/b.js"></script><script xlink:href="/c.js"></script></svg>');
  expect(code.match(/<script/gi)).toHaveLength(3);
  expect(code).not.toContain("nonce");
});

test("the frame's own script is the one its policy names, whatever the options", async () => {
  for (const options of [{}, { animate: false, css: "p { color: red }" }]) {
    const container = document.body.appendChild(document.createElement("div"));
    const widget = createWidget({ container, opaqueOrigin: true, csp: approvedOnly("<p>Hi</p>").csp, ...options });
    widget.ready.catch(() => {}); // jsdom runs no frame
    const html = await vi.waitFor(() => container.querySelector("iframe")!.srcdoc || Promise.reject(new Error("no frame yet")));
    const scripts = [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("script:not([type])")];
    expect(scripts.map((script) => `sha256-${createHash("sha256").update(script.textContent).digest("base64")}`)).toEqual([FRAME_SCRIPT]);
    widget.dispose();
  }
});
