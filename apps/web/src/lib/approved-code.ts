/** Generative Frame's own script, which starts the frame: the same text in every frame, whatever its options (`approved-code.test.ts` checks it at each upgrade). */
export const FRAME_SCRIPT = "sha256-96x/9UAHMN9huVwDWQ7vDXxCtWxDovA74yZFbOAq8mM=";

/**
 * An approved page's code and the policy its frame enforces, so that the only scripts that run are
 * those a person approved: each carries a nonce made here, for this one frame. Text the page shows
 * later (a cell holding markup, a `javascript:` link) has no nonce and stays text. Neither does an
 * `onclick="…"` attribute run, the page's own included: its scripts add their listeners.
 */
export function approvedOnly(code: string): { code: string; csp: string } {
  const nonce = crypto.randomUUID();
  const page = new DOMParser().parseFromString(code, "text/html");
  for (const script of page.querySelectorAll("script")) script.setAttribute("nonce", nonce);
  return {
    code: page.documentElement.innerHTML,
    csp: `default-src 'none'; script-src 'nonce-${nonce}' '${FRAME_SCRIPT}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'`,
  };
}
