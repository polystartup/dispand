// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { createWidget } from "generative-frame";
import { expect, test, vi } from "vitest";
import { approvedOnly, FRAME_SCRIPT } from "./approved-code.ts";
import { CLOSE_EXITS } from "./closed-exits.ts";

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

test("a closed page loses its frames and links before it runs, and Dispand's script runs first, with the nonce", () => {
  const page =
    '<link rel="preconnect" href="https://a.example"><p>Jobs</p><iframe src="https://b.example"></iframe><object data="/c"></object><script>go()</script>';
  const { code, csp } = approvedOnly(page, true);
  const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
  expect(code).not.toMatch(/<(link|iframe|object)/i);
  const scripts = [...new DOMParser().parseFromString(code, "text/html").querySelectorAll("script")];
  expect(scripts.map((script) => [script.nonce || script.getAttribute("nonce"), script.textContent === CLOSE_EXITS])).toEqual([
    [nonce, true],
    [nonce, false],
  ]);
  expect(csp).toContain("webrtc 'block'");
  expect(approvedOnly(page).code).toContain("<iframe");
  expect(approvedOnly(page).csp).not.toContain("webrtc");
  // Nor in a template a script clones, or a declarative shadow root.
  const held = approvedOnly(
    '<template shadowrootmode="open"><p>Jobs</p><template><link rel="preconnect" href="https://a.example"></template><iframe></iframe></template>',
    true,
  ).code;
  expect(held).not.toMatch(/<(link|iframe)|shadowrootmode/i);
  expect(held).toContain("<p>Jobs</p>");
  expect(approvedOnly("<svg><template></template></svg><p>Jobs</p>", true).code).toContain("<p>Jobs</p>");
});
