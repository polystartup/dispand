import { useLayoutEffect, useRef, useState } from "react";

/** The editor open on a list page. A search link opens its record; the person's own choice in the
 * list (another row, Create, Close) wins over it until a new link arrives. */
export function useResourceEditor<T>(link: string | undefined, clearLink?: () => void) {
  const [state, setState] = useState<{ link?: string; manual?: T | null }>({ link });
  // A new link replaces the editor; clearing the current one keeps the person's choice.
  if (state.link !== link) setState(link ? { link } : { ...state, link });
  // The state on screen, or null once the page is gone: a save that finishes after its editor was
  // replaced or left closes nothing.
  const shown = useRef<typeof state | null>(null);
  useLayoutEffect(() => {
    shown.current = state;
    return () => {
      shown.current = null;
    };
  });
  return {
    manual: state.manual,
    open: (manual: T) => setState({ link, manual }),
    close: () => {
      if (shown.current !== state) return;
      setState({ link, manual: null });
      if (link) clearLink?.();
    },
  };
}
