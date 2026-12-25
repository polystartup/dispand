import type { Page } from "@playwright/test";

/** The smallest side a touch target may have, in CSS pixels (every control is 44px at least). */
const TOUCH = 44;

type Small = { name: string; w: number; h: number };

/**
 * The controls on the page whose touch area is under 44 by 44 pixels. A control's area is what a finger
 * landing there reaches: its box, or the padded hit area around it (the small "+" buttons), measured along
 * the axes through its center. Controls
 * that are hidden, disabled, or scrolled out of their frame are not counted; running text links are
 * exempt, as in WCAG 2.5.8.
 */
export function smallTargets(page: Page): Promise<Small[]> {
  return page.evaluate((min) => {
    const sel =
      "a[href], button, summary, select, textarea, input:not([type=hidden]), [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=option], [role=combobox], [role=gridcell], [role=rowheader]";
    const out: { name: string; w: number; h: number }[] = [];
    const seen = new Set<string>();
    const hits = (el: Element, x: number, y: number) => {
      const at = document.elementFromPoint(x, y);
      return !!at && (el.contains(at) || at.closest("label")?.contains(el) === true || el.closest("label")?.contains(at) === true);
    };
    // While a menu or dialog is open nothing outside it can be touched.
    const layer = document.querySelector("[role=menu], [role=dialog], [role=listbox]");
    for (const input of layer ? layer.querySelectorAll<HTMLElement>(sel) : document.querySelectorAll<HTMLElement>(sel)) {
      // A checkbox, radio or switch is touched through its label (through its label); one hidden
      // for the label's own look (a 1px input) is that label's control.
      const own = input.getBoundingClientRect();
      const label = input instanceof HTMLInputElement && ["checkbox", "radio"].includes(input.type) ? input.labels?.[0] : undefined;
      if (label && own.width <= 2) continue;
      const el = label ?? input;
      if (el.closest("[aria-hidden=true], [inert], [hidden]") || (input as HTMLButtonElement).disabled || input.getAttribute("aria-disabled") === "true")
        continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none") continue;
      // A hidden input behind a styled label (checkbox, radio, file): the label is the control.
      if (el instanceof HTMLInputElement && el.type === "file") continue;
      // The canvas library's attribution link is its own, not ours to resize.
      if (el.closest(".react-flow__attribution")) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // A link inside a sentence is exempt; so is a visually-hidden skip link.
      if (
        el.tagName === "A" &&
        style.display === "inline" &&
        el.parentElement &&
        /\S/.test(el.parentElement.childNodes[0]?.textContent ?? el.parentElement.textContent ?? "") &&
        el.parentElement.tagName !== "NAV"
      ) {
        const p = el.parentElement;
        if (["P", "LI", "SPAN", "DIV"].includes(p.tagName) && (p.textContent ?? "").trim().length > (el.textContent ?? "").trim().length + 3) continue;
      }
      // Clipped away by a scroller or the viewport's own edges: nothing to touch there.
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) continue;
      if (!hits(el, cx, cy)) continue;
      if (r.width >= min - 0.5 && r.height >= min - 0.5) continue;
      // How far a finger reaches from the center along an axis, up to half a target: until what is under it
      // is not this control. Another control there shares the gap (the nearest wins) once their centers are a target apart.
      const reach = (dx: number, dy: number) => {
        for (let d = 1; d <= min / 2; d++) {
          const x = cx + dx * d;
          const y = cy + dy * d;
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return min / 2;
          const at = document.elementFromPoint(x, y);
          if (!at) return d - 1;
          if (el.contains(at) || at.closest("label")?.contains(el) === true || el.closest("label")?.contains(at) === true) continue;
          const other = at.closest(sel)?.getBoundingClientRect();
          if (!other) return d - 1;
          // The two share the gap fairly only when their centers are a full target apart.
          return Math.hypot(other.left + other.width / 2 - cx, other.top + other.height / 2 - cy) >= min - 1 ? min / 2 : d - 1;
        }
        return min / 2;
      };
      if (reach(-1, 0) + reach(1, 0) >= min - 1 && reach(0, -1) + reach(0, 1) >= min - 1) continue;
      const name = (input.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("title") || "")
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 50);
      const key = `${el.tagName}|${el.getAttribute("role") ?? ""}|${name}|${Math.round(r.width)}x${Math.round(r.height)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[${el.getAttribute("role")}]` : ""} "${name}"`,
        w: Math.round(r.width),
        h: Math.round(r.height),
      });
    }
    return out;
  }, TOUCH);
}

/** How far the page scrolls sideways past the viewport (0: it does not). */
export const sidewaysOverflow = (page: Page) => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));

/** The canvas's link handles that another control's area covers: a finger can't start a link from them. */
export const coveredHandles = (page: Page) =>
  page.evaluate(() =>
    // Under an open dialog or menu nothing on the canvas is touched.
    (document.querySelector("[role=menu], [role=dialog], [role=listbox]") ? [] : [...document.querySelectorAll<HTMLElement>(".react-flow__handle")])
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && !at?.closest(".react-flow__handle");
      })
      .map((el) => el.getAttribute("data-nodeid") + " " + el.getAttribute("data-handleid")),
  );
