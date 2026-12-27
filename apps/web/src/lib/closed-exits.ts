/**
 * What a page with Dispand powers can't hold: a nested frame brings a fresh window, with the WebRTC taken from this
 * one; a `<link>` opens a connection by its hints (`preconnect`, `dns-prefetch`, `prefetch`...) that no policy covers.
 */
export const NO_EXIT = "iframe, frame, frameset, object, embed, portal, fencedframe, link";

/**
 * Runs in the frame of a page with Dispand powers, before any script of its own (the first script, `approvedOnly`): the
 * ways out its policy leaves are removed, so that what the page reads stays in it. The policy already refuses every
 * request but data and blob images; what it can't refuse goes here: WebRTC, a remote voice, a nested frame (whose
 * fresh window would have them back), a `<link>` hint, a shadow root (which a search can't see into), and `document.write`.
 * Each HTML insertion strips them as it inserts. Proven per browser by `assistant.spec.ts`.
 */
export function closeExits(selector: string): void {
  const lock = (target: object, name: string, value: unknown) => {
    try {
      Object.defineProperty(target, name, { value, writable: false, configurable: false });
    } catch {
      // A property the browser made unconfigurable stays: the probes say whether it matters.
    }
  };
  const refuse = () => {
    throw new DOMException("This page can't do that.", "SecurityError");
  };
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
    "RTCDataChannel",
    "RTCIceCandidate",
    "RTCSessionDescription",
    "RTCRtpSender",
    "RTCRtpReceiver",
    "RTCRtpTransceiver",
    "RTCSctpTransport",
    "RTCDtlsTransport",
    "RTCIceTransport",
    "speechSynthesis",
    "SpeechSynthesisUtterance",
    "webkitSpeechRecognition",
    "SpeechRecognition",
  ])
    for (const target of [window, Window.prototype]) if (Object.getOwnPropertyDescriptor(target, name)) lock(target, name, undefined);
  // What a node holds that it can't, removed; the node itself is refused, as removing it would leave it to be inserted.
  const strip = (node: Node | null | undefined) => {
    if (!node) return;
    if (node instanceof Element && node.matches(selector)) refuse();
    if ("querySelectorAll" in node) for (const found of (node as ParentNode).querySelectorAll(selector)) found.remove();
  };
  strip(document);
  const meta = document.createElement("meta");
  meta.httpEquiv = "x-dns-prefetch-control";
  meta.content = "off";
  document.head?.prepend(meta);
  // What makes an element from a name: refused for those it can't hold.
  type Method = (this: unknown, ...args: unknown[]) => unknown;
  const original = (proto: object, name: string) => Object.getOwnPropertyDescriptor(proto, name)?.value as Method;
  const created = original(Document.prototype, "createElement");
  const createdNs = original(Document.prototype, "createElementNS");
  const named = (name: string) => {
    try {
      return (created.call(document, name) as Element).matches(selector);
    } catch {
      return false;
    }
  };
  lock(Document.prototype, "createElement", function (this: Document, name: string, options?: ElementCreationOptions) {
    if (named(String(name))) refuse();
    return created.call(this, name, options);
  });
  lock(Document.prototype, "createElementNS", function (this: Document, ns: string | null, name: string, options?: ElementCreationOptions) {
    const element = createdNs.call(this, ns, name, options) as Element;
    if (element.matches(selector)) refuse();
    return element;
  });
  // Every way a node enters a tree: what it brings is stripped first, and what a parse made, right after.
  const before = (proto: object, name: string) => {
    const own = Object.getOwnPropertyDescriptor(proto, name)?.value as ((...args: unknown[]) => unknown) | undefined;
    if (!own) return;
    lock(proto, name, function (this: unknown, ...args: unknown[]) {
      for (const arg of args) if (arg instanceof Node) strip(arg);
      return own.apply(this, args);
    });
  };
  for (const proto of [Node.prototype]) for (const name of ["appendChild", "insertBefore", "replaceChild"]) before(proto, name);
  for (const proto of [Element.prototype, Document.prototype, DocumentFragment.prototype, CharacterData.prototype, DocumentType.prototype])
    for (const name of ["append", "prepend", "replaceChildren", "before", "after", "replaceWith", "moveBefore"]) before(proto, name);
  before(Element.prototype, "insertAdjacentElement");
  before(Range.prototype, "insertNode");
  before(Range.prototype, "surroundContents");
  // Markup is parsed apart, where nothing it holds is live, stripped, and only then inserted: a hint acts as it is inserted.
  const fragmentOf = original(Range.prototype, "createContextualFragment");
  const inert = (context: Node, markup: unknown) => {
    const range = document.createRange();
    range.selectNodeContents(context);
    const fragment = fragmentOf.call(range, markup === null ? "" : markup) as DocumentFragment;
    strip(fragment);
    return fragment;
  };
  const setter = (proto: object, name: string, set: (this: Element, value: unknown, native: (value: unknown) => void) => void) => {
    const own = Object.getOwnPropertyDescriptor(proto, name);
    if (!own?.set) return;
    try {
      // Its getter stays as it is.
      Object.defineProperty(proto, name, {
        set(this: Element, value: unknown) {
          set.call(this, value, (v) => own.set?.call(this, v));
        },
        configurable: false,
      });
    } catch {
      // As above.
    }
  };
  setter(Element.prototype, "innerHTML", function (value, native) {
    // A template's content is inert already.
    if (this instanceof HTMLTemplateElement) {
      native(value);
      strip(this.content);
    } else this.replaceChildren(inert(this, value));
  });
  setter(Element.prototype, "outerHTML", function (value, native) {
    const parent = this.parentNode;
    // No parent, or the document: the browser's own answer (nothing, or an error).
    if (!parent || parent instanceof Document) native(value);
    else this.replaceWith(inert(parent instanceof Element ? parent : document.body, value));
  });
  const adjacent = original(Element.prototype, "insertAdjacentHTML");
  lock(Element.prototype, "insertAdjacentHTML", function (this: Element, position: string, markup: unknown) {
    const where = String(position).toLowerCase();
    const outside = where === "beforebegin" || where === "afterend";
    const parent = this.parentNode;
    if (!["beforebegin", "afterbegin", "beforeend", "afterend"].includes(where) || (outside && (!parent || parent instanceof Document)))
      return adjacent.call(this, position, "");
    const fragment = inert(outside ? (parent instanceof Element ? parent : document.body) : this, markup);
    if (where === "beforebegin") this.before(fragment);
    else if (where === "afterbegin") this.prepend(fragment);
    else if (where === "beforeend") this.append(fragment);
    else this.after(fragment);
  });
  // No shadow root can be made (below), so none has markup to take.
  setter(ShadowRoot.prototype, "innerHTML", refuse);
  // A shadow root hides what it holds from the search, a declarative one included; and a written document starts over.
  lock(Element.prototype, "attachShadow", refuse);
  lock(Element.prototype, "setHTMLUnsafe", refuse);
  lock(ShadowRoot.prototype, "setHTMLUnsafe", refuse);
  lock(Document, "parseHTMLUnsafe", refuse);
  for (const name of ["write", "writeln", "open"]) lock(Document.prototype, name, refuse);
  const exec = original(Document.prototype, "execCommand");
  lock(Document.prototype, "execCommand", function (this: Document, command: string, ...rest: unknown[]) {
    if (/^insert(html|image)$/i.test(String(command))) refuse();
    return exec.call(this, command, ...rest);
  });
}

/** `closeExits` as the frame's first script runs it. */
export const CLOSE_EXITS = `(${closeExits.toString()})(${JSON.stringify(NO_EXIT)});`;
