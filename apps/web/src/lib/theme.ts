import { reducedMotion } from "./motion.ts";

export type Theme = "system" | "light" | "dark";

const KEY = "dispand-theme";

/** Runs before first paint (inline in <head>) so a saved choice never flashes the other theme. */
export const themeInitScript = `try{var t=localStorage.getItem("${KEY}");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

export function readTheme(): Theme {
  try {
    const value = localStorage.getItem(KEY);
    if (value === "light" || value === "dark") return value;
  } catch {
    // storage unavailable: follow the system
  }
  return "system";
}

/** A theme chosen in the menu: the two palettes crossfade in place (styles/tokens.css), at once with reduced motion. */
export function chooseTheme(theme: Theme): void {
  if (!document.startViewTransition || reducedMotion()) return saveTheme(theme);
  const root = document.documentElement;
  root.dataset.themeFade = "";
  const fade = document.startViewTransition(() => saveTheme(theme));
  // A second choice before this one shows skips its fade: the theme is still saved.
  fade.ready.catch(() => {});
  void fade.finished.finally(() => delete root.dataset.themeFade);
}

export function saveTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // storage unavailable: the choice lasts until reload
  }
}
