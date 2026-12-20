/** Motion played from script, which the stylesheet's reduced-motion rule doesn't reach: skip it there. */
export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
