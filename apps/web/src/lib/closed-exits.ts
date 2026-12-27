/**
 * What a page with Dispand powers can't hold: a nested frame brings a fresh window, with the WebRTC taken from this
 * one; a `<link>` opens a connection by its hints (`preconnect`, `dns-prefetch`, `prefetch`...) that no policy covers,
 * and speculation rules prefetch.
 */
export const NO_EXIT = 'iframe, frame, frameset, object, embed, portal, fencedframe, link, script[type="speculationrules" i]';

/**
 * Runs in the frame of a page with Dispand powers, before any script of its own (the first script, `approvedOnly`): the
 * ways out its policy leaves are removed, so that the page can't send what it reads from the browser itself (what it
 * writes through its other powers goes where they write). The policy already refuses every
 * request but data and blob images; what it can't refuse goes here: WebRTC, a remote voice, a nested frame (whose
 * fresh window would have them back), a `<link>` hint, a shadow root (which a search can't see into), and `document.write`.
 * Each HTML insertion strips them before it inserts. Proven per browser by `assistant.spec.ts`.
 *
 * The page's code runs in this same realm and may redefine any method it reaches, `Function.prototype.call` and the
 * iterators included: so every method used here is taken as the browser made it, before the page runs, and called
 * through `Reflect.apply` as taken then. Nothing here iterates, spreads or calls a method of an object the page can
 * change, and a value the page gives is converted once, then passed on as that string.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- one function, as it runs stringified in the frame: nothing outside it is there.
export function closeExits(selector: string): void {
  type Fn = (...args: never[]) => unknown;
  const apply = Reflect.apply;
  const define = Object.defineProperty;
  const describe = Object.getOwnPropertyDescriptor;
  const call = <T = unknown>(fn: Fn | undefined, self: unknown, ...args: unknown[]): T => apply(fn as Fn, self, args) as T;
  const method = (proto: object, name: string) => describe(proto, name)?.value as Fn | undefined;
  const getter = (proto: object, name: string) => Reflect.get(describe(proto, name) ?? {}, "get") as Fn | undefined;
  const doc = document;
  const nodeTypeOf = getter(Node.prototype, "nodeType");
  const parentOf = getter(Node.prototype, "parentNode");
  const matches = method(Element.prototype, "matches");
  const remove = method(Element.prototype, "remove");
  const search = {
    1: method(Element.prototype, "querySelectorAll"),
    9: method(Document.prototype, "querySelectorAll"),
    11: method(DocumentFragment.prototype, "querySelectorAll"),
  };
  const lengthOf = getter(NodeList.prototype, "length");
  const item = method(NodeList.prototype, "item");
  const contentOf = getter(HTMLTemplateElement.prototype, "content");
  const bodyOf = getter(Document.prototype, "body");
  const createRange = method(Document.prototype, "createRange");
  const selectContents = method(Range.prototype, "selectNodeContents");
  const fragmentOf = method(Range.prototype, "createContextualFragment");
  const lower = method(String.prototype, "toLowerCase");

  const lock = (target: object, name: string, value: unknown) => {
    try {
      define(target, name, { value, writable: false, configurable: false });
    } catch {
      // A property the browser made unconfigurable stays: the probes say whether it matters.
    }
  };
  const refuse = () => {
    throw new DOMException("This page can't do that.", "SecurityError");
  };
  const taken = (
    "RTCPeerConnection webkitRTCPeerConnection mozRTCPeerConnection RTCDataChannel RTCIceCandidate RTCSessionDescription RTCRtpSender RTCRtpReceiver " +
    "RTCRtpTransceiver RTCSctpTransport RTCDtlsTransport RTCIceTransport speechSynthesis SpeechSynthesisUtterance webkitSpeechRecognition SpeechRecognition"
  ).split(" ");
  for (const name of taken) for (const target of [window, Window.prototype]) if (describe(target, name)) lock(target, name, undefined);

  /** A node's type, or 0 for what isn't a node (the browser's own check: its getter throws on anything else). */
  const typeOf = (node: unknown): number => {
    try {
      return call<number>(nodeTypeOf, node);
    } catch {
      return 0;
    }
  };
  // What a node holds that it can't, removed; the node itself is refused, as removing it would leave it to be inserted.
  const strip = (node: unknown) => {
    const type = typeOf(node);
    if (type === 1 && call<boolean>(matches, node, selector)) refuse();
    const searched = type === 1 || type === 9 || type === 11 ? search[type] : undefined;
    if (!searched) return;
    const found = call<NodeList>(searched, node, selector);
    for (let i = call<number>(lengthOf, found) - 1; i >= 0; i--) call(remove, call(item, found, i));
    // A template's content is a fragment of its own, which a clone brings out.
    const templates = call<NodeList>(searched, node, "template");
    for (let i = 0; i < call<number>(lengthOf, templates); i++) {
      let content: unknown;
      try {
        content = call(contentOf, call(item, templates, i));
      } catch {
        continue; // One in SVG or MathML: no content.
      }
      strip(content);
    }
  };
  strip(doc);
  const meta = doc.createElement("meta");
  meta.httpEquiv = "x-dns-prefetch-control";
  meta.content = "off";
  doc.head?.prepend(meta);

  // What makes an element from a name: made once, then refused if it is one the page can't hold.
  for (const name of ["createElement", "createElementNS"]) {
    const made = method(Document.prototype, name);
    lock(Document.prototype, name, function (this: unknown, ...args: unknown[]) {
      const element = apply(made as Fn, this, args) as unknown;
      if (call<boolean>(matches, element, selector)) refuse();
      return element;
    });
  }
  // Every way a node enters a tree: what it brings is stripped first. `native` keeps each as the browser made it, in an
  // object of no prototype, read by its own keys alone: nothing the page redefines is on the way.
  const native = Object.create(null) as Record<string, Fn | undefined>;
  const before = (proto: object, name: string) => {
    const own = method(proto, name);
    if (!own) return;
    if (proto === Element.prototype) native[name] = own;
    lock(proto, name, function (this: unknown, ...args: unknown[]) {
      for (let i = 0; i < args.length; i++) strip(args[i]);
      return apply(own, this, args) as unknown;
    });
  };
  for (const name of ["appendChild", "insertBefore", "replaceChild"]) before(Node.prototype, name);
  for (const proto of [Element.prototype, Document.prototype, DocumentFragment.prototype, CharacterData.prototype, DocumentType.prototype])
    for (const name of ["append", "prepend", "replaceChildren", "before", "after", "replaceWith", "moveBefore"]) before(proto, name);
  before(Element.prototype, "insertAdjacentElement");
  before(Range.prototype, "insertNode");
  before(Range.prototype, "surroundContents");
  before(HTMLSelectElement.prototype, "add");
  before(HTMLOptionsCollection.prototype, "add");
  // What parses markup into nodes gives them stripped: a node never holds one it can't, even before it is inserted.
  const parse = (proto: object | undefined, name: string) => {
    const own = proto && method(proto, name);
    if (!own) return;
    lock(proto, name, function (this: unknown, ...args: unknown[]) {
      const made = apply(own, this, args) as unknown;
      strip(made);
      return made;
    });
  };
  parse(DOMParser.prototype, "parseFromString");
  parse(Range.prototype, "createContextualFragment");
  const xslt = (window as unknown as { XSLTProcessor?: { prototype: object } }).XSLTProcessor?.prototype;
  parse(xslt, "transformToFragment");
  parse(xslt, "transformToDocument");

  // Markup is parsed apart, where nothing it holds is live, stripped, and only then inserted: a hint acts as it is inserted.
  const inert = (context: unknown, markup: unknown) => {
    const range = call(createRange, doc);
    call(selectContents, range, context);
    const fragment = call(fragmentOf, range, markup === null ? "" : markup);
    strip(fragment);
    return fragment;
  };
  /** Where markup put around an element is parsed: in its parent, or the body when that is a fragment. */
  const around = (parent: unknown) => (typeOf(parent) === 1 ? parent : call(bodyOf, doc));
  const setter = (proto: object, name: string, set: (self: unknown, value: unknown, own: Fn) => void) => {
    const own = Reflect.get(describe(proto, name) ?? {}, "set") as Fn | undefined;
    if (!own) return;
    try {
      // Its getter stays as it is.
      define(proto, name, {
        set(this: unknown, value: unknown) {
          set(this, value, own);
        },
        configurable: false,
      });
    } catch {
      // As above.
    }
  };
  setter(Element.prototype, "innerHTML", (self, value, own) => {
    let content: unknown;
    try {
      content = call(contentOf, self);
    } catch {
      // Not a template.
    }
    // A template's content is inert already.
    if (content) {
      call(own, self, value);
      strip(content);
    } else call(native.replaceChildren, self, inert(self, value));
  });
  setter(Element.prototype, "outerHTML", (self, value, own) => {
    const parent = call(parentOf, self);
    // No parent, or the document: the browser's own answer (nothing, or an error), for no markup.
    if (!parent || typeOf(parent) === 9) call(own, self, "");
    else call(native.replaceWith, self, inert(around(parent), value));
  });
  const adjacent = method(Element.prototype, "insertAdjacentHTML");
  const places = { beforebegin: "before", afterbegin: "prepend", beforeend: "append", afterend: "after" } as const;
  lock(Element.prototype, "insertAdjacentHTML", function (this: unknown, position: unknown, markup: unknown) {
    const where = call<string>(lower, `${position as string}`);
    const place = where === "beforebegin" || where === "afterbegin" || where === "beforeend" || where === "afterend" ? places[where] : undefined;
    const outside = place === "before" || place === "after";
    const parent = call(parentOf, this);
    // A position it doesn't know, or none outside: the browser's own error, for no markup.
    if (!place || (outside && (!parent || typeOf(parent) === 9))) return call(adjacent, this, where, "");
    call(native[place], this, inert(outside ? around(parent) : this, markup));
  });
  // What sets a node in place without the methods above: stripped first.
  for (const [proto, name] of [
    [Document.prototype, "body"],
    [HTMLTableElement.prototype, "caption"],
    [HTMLTableElement.prototype, "tHead"],
    [HTMLTableElement.prototype, "tFoot"],
  ] as const)
    setter(proto, name, (self, value, own) => {
      strip(value);
      call(own, self, value);
    });
  // No shadow root can be made (below), so none has markup to take.
  setter(ShadowRoot.prototype, "innerHTML", refuse);
  // A shadow root hides what it holds from the search, a declarative one included; and a written document starts over.
  lock(Element.prototype, "attachShadow", refuse);
  for (const proto of [Element.prototype, ShadowRoot.prototype])
    for (const name of "setHTMLUnsafe setHTML streamHTMLUnsafe streamAppendHTMLUnsafe streamPrependHTMLUnsafe streamBeforeHTMLUnsafe streamAfterHTMLUnsafe streamReplaceWithHTMLUnsafe".split(
      " ",
    ))
      lock(proto, name, refuse);
  lock(Document, "parseHTMLUnsafe", refuse);
  lock(Document, "parseHTML", refuse);
  for (const name of ["write", "writeln", "open"]) lock(Document.prototype, name, refuse);
  const exec = method(Document.prototype, "execCommand");
  lock(Document.prototype, "execCommand", function (this: unknown, command: unknown, ui: unknown, value: unknown) {
    const name = `${command as string}`;
    const named = call<string>(lower, name);
    if (named === "inserthtml" || named === "insertimage") refuse();
    return call(exec, this, name, ui, value);
  });
}

/** `closeExits` as the frame's first script runs it. */
export const CLOSE_EXITS = `(${closeExits.toString()})(${JSON.stringify(NO_EXIT)});`;
