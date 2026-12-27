// @vitest-environment jsdom
import { beforeAll, expect, test } from "vitest";
import { closeExits, NO_EXIT } from "./closed-exits.ts";

// The guard as the frame runs it, here in jsdom: it locks this file's window, as it does the frame's. Each browser's own
// ways are tried end to end (`assistant.spec.ts`); this tries the guard's logic, path by path.

const refused = { name: "SecurityError" };
/** An object as the page's code sees it: any method, the deprecated ones included, to call or to replace. */
const loose = (o: object) => o as Record<string | symbol, (...args: unknown[]) => unknown>;
const exits = () => document.querySelectorAll("iframe, object, embed, link").length;

beforeAll(() => {
  document.head.innerHTML = '<link rel="preconnect" href="https://a.example">';
  document.body.innerHTML = '<p id="kept">Jobs</p><iframe></iframe><template id="held"><iframe></iframe></template>';
  closeExits(NO_EXIT);
});

test("what the page already holds is taken out, template contents included, and DNS prefetching is off", () => {
  expect(exits()).toBe(0);
  expect((document.getElementById("held") as HTMLTemplateElement).content.querySelectorAll("iframe")).toHaveLength(0);
  expect(document.getElementById("kept")?.textContent).toBe("Jobs");
  expect(document.head.querySelector("meta[http-equiv=x-dns-prefetch-control]")?.getAttribute("content")).toBe("off");
});

test("an element it can't hold is never made, by either name", () => {
  expect(() => document.createElement("iframe")).toThrow(expect.objectContaining(refused));
  expect(() => document.createElement("LINK")).toThrow(expect.objectContaining(refused));
  expect(() => document.createElementNS("http://www.w3.org/1999/xhtml", "object")).toThrow(expect.objectContaining(refused));
  expect(document.createElement("div").tagName).toBe("DIV");
});

test("markup is stripped before it is inserted, however it is assigned", () => {
  const div = document.body.appendChild(document.createElement("div"));
  div.innerHTML = "<p>a</p><iframe></iframe><link rel=preconnect href=https://b.example>";
  expect(div.innerHTML).toBe("<p>a</p>");
  div.insertAdjacentHTML("beforeend", "<embed><b>b</b>");
  div.insertAdjacentHTML("afterbegin", "<object></object><i>c</i>");
  const inner = div.appendChild(document.createElement("span"));
  inner.insertAdjacentHTML("beforebegin", "<iframe></iframe>");
  inner.insertAdjacentHTML("afterend", "<u>d</u>");
  inner.outerHTML = "<iframe></iframe><s>e</s>";
  expect(div.innerHTML).toBe("<i>c</i><p>a</p><b>b</b><s>e</s><u>d</u>");
  expect(() => loose(div).insertAdjacentHTML!.call(div, "nowhere", "<p>")).toThrow();
  // A template's content is inert: stripped all the same.
  const template = document.createElement("template");
  template.innerHTML = "<iframe></iframe><p>f</p>";
  expect(template.content.childNodes).toHaveLength(1);
  // Detached, outerHTML has no parent to write in: the browser's own answer, for no markup.
  const detached = document.createElement("p");
  detached.outerHTML = "<iframe></iframe>";
  expect(exits()).toBe(0);
});

test("a node it can't hold is refused as it is inserted, and what one holds is taken out", () => {
  const parsed = new DOMParser().parseFromString("<p>g<iframe></iframe></p><link rel=preconnect href=https://c.example>", "text/html");
  expect(parsed.querySelectorAll("iframe, link")).toHaveLength(0);
  const fragment = document.createRange().createContextualFragment("<template><iframe></iframe></template><p>h</p>");
  expect((fragment.firstChild as HTMLTemplateElement).content.childNodes).toHaveLength(0);
  const foreign = document.implementation.createHTMLDocument("");
  const div = document.createElement("div");
  div.append(foreign.importNode(parsed.body.firstChild!, true));
  document.body.append(div);
  expect(div.innerHTML).toBe("<p>g</p>");
  const range = document.createRange();
  range.selectNodeContents(div);
  for (const insert of [
    (n: Node) => document.body.appendChild(n),
    (n: Node) => document.body.insertBefore(n, null),
    (n: Node) => div.replaceChildren(n),
    (n: Node) => div.before(n),
    (n: Node) => range.insertNode(n),
  ])
    expect(() => insert(foreign.createElement("iframe"))).toThrow(expect.objectContaining(refused));
  const table = document.body.appendChild(document.createElement("table"));
  expect(() => (table.caption = foreign.createElement("caption"))).not.toThrow();
  expect(exits()).toBe(0);
});

test("what would hide or rewrite the document is refused", () => {
  const div = document.createElement("div");
  expect(() => div.attachShadow({ mode: "open" })).toThrow(expect.objectContaining(refused));
  expect(() => loose(document).write!.call(document, "<iframe></iframe>")).toThrow(expect.objectContaining(refused));
  expect(() => document.open()).toThrow(expect.objectContaining(refused));
  expect(() => loose(document).execCommand!.call(document, "insertHTML", false, "<iframe></iframe>")).toThrow(expect.objectContaining(refused));
  expect(() => loose(document).execCommand!.call(document, "bold")).not.toThrow(expect.objectContaining(refused));
});

test("a page that redefines what the guard uses changes nothing it does", () => {
  const none = () => document.createDocumentFragment().childNodes;
  Object.assign(loose(Element.prototype), { matches: () => false, querySelectorAll: none });
  Object.assign(loose(DocumentFragment.prototype), { querySelectorAll: none });
  Object.assign(loose(NodeList.prototype), { item: () => null });
  Object.defineProperty(HTMLTemplateElement, Symbol.hasInstance, { value: () => true });
  const div = document.body.appendChild(document.createElement("div"));
  div.innerHTML = "<link rel=preconnect href=https://d.example><p>i</p>";
  expect(loose(Document.prototype).querySelectorAll!.call(document, "link")).toHaveLength(0);
  expect(() => document.createElement("iframe")).toThrow(expect.objectContaining(refused));
});
