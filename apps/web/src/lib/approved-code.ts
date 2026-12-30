import { CLOSE_EXITS, NO_EXIT } from "./closed-exits.ts";
import { randomId } from "./random-id.ts";

/** Generative Frame's own script, which starts the frame: the same text in every frame, whatever its options (`approved-code.test.ts` checks it at each upgrade). */
export const FRAME_SCRIPT = "sha256-PjUaf88UVlRoQUqSnvDpqJ07zL58Ou8RqKVYkBtssK0=";

/**
 * An approved page's code and the policy its frame enforces, so that the only scripts that run are
 * those a person approved: each carries a nonce made here, for this one frame, but one loaded from an
 * address (`src`), whose text nobody approved. Text the page shows
 * later (a cell holding markup, a `javascript:` link) has no nonce and stays text. Neither does an
 * `onclick="…"` attribute run, the page's own included: its scripts add their listeners.
 * An approved script can read its nonce and give it on: text it wrote then runs, and a script of another host
 * still isn't requested, as the frame inherits the page's policy too (`assistant.spec.ts`, in three browsers).
 * `closed`: the page has Dispand powers, and its exits are closed (`closed-exits.ts`).
 */
export function approvedOnly(code: string, closed = false): { code: string; csp: string } {
  const nonce = randomId();
  const page = new DOMParser().parseFromString(code, "text/html");
  for (const script of page.querySelectorAll("script")) {
    if (["src", "href", "xlink:href"].some((name) => script.hasAttribute(name))) script.removeAttribute("nonce");
    else script.setAttribute("nonce", nonce);
  }
  // A page with Dispand powers: what it can't hold goes before it runs, and Dispand's own script comes first (`closeExits`).
  if (closed) {
    // A template holds markup a script can clone, and a declarative shadow root would hide it from `closeExits`.
    const clean = (root: ParentNode) => {
      for (const node of root.querySelectorAll(NO_EXIT)) node.remove();
      for (const template of root.querySelectorAll("template")) {
        // One in SVG or MathML is no template: it holds no content.
        if (!(template instanceof HTMLTemplateElement)) continue;
        template.removeAttribute("shadowrootmode");
        template.removeAttribute("shadowroot");
        clean(template.content);
      }
    };
    clean(page);
    const first = Object.assign(page.createElement("script"), { textContent: CLOSE_EXITS });
    first.setAttribute("nonce", nonce);
    page.head.prepend(first);
  }
  return {
    code: page.documentElement.innerHTML,
    csp: `default-src 'none'; script-src 'nonce-${nonce}' '${FRAME_SCRIPT}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'${closed ? "; webrtc 'block'" : ""}`,
  };
}
