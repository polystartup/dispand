// What jsdom lacks and the chat's thread uses on mount (assistant-ui's viewport): no layout, no observers.
class NoResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= NoResizeObserver as never;
Element.prototype.scrollTo ??= function () {};
Element.prototype.scrollIntoView ??= function () {};
// Radix's Select opens on pointer events.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= function () {};
// Read by the composer of a shared chat, which says so shorter on a phone.
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as never;
