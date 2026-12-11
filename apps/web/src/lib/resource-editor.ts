import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";

/** A search link selects an existing record. A subsequent choice in the list (including Create)
 * wins over that link, even if a refetch later brings its record into the list. */
export function useResourceEditor<T>(link: string | undefined, dismissLink?: () => Promise<void> | void) {
  type Choice = { link?: string; manual?: T | null };
  type Editor = { choice: Choice; afterDismissal?: Choice };
  const [editor, setEditor] = useState<Editor>({ choice: { link } });
  const { choice } = editor;
  if (choice.link !== link) setEditor({ choice: { link } });

  const live = useRef<Editor | null>(null);
  useLayoutEffect(() => {
    live.current = editor;
    return () => {
      live.current = null;
    };
  }, [editor]);
  const router = useRouter({ warn: false });
  // Navigation can change the address while the destination is still loading.
  const href = router?.state.location.href;

  function dismiss(afterDismissal: Choice) {
    // A save can finish after dismissal, a second editor, a workspace switch or a navigation.
    if (live.current?.choice !== choice) return false;
    if (live.current.afterDismissal) {
      // A write can finish while Escape is already clearing the link. Keep its saved outcome.
      if (afterDismissal === choice || live.current.afterDismissal !== choice) return false;
      setEditor((current) => {
        if (current.choice !== choice) return current;
        return current.afterDismissal ? { choice, afterDismissal } : { choice: afterDismissal };
      });
      return true;
    }
    if (router && router.latestLocation.href !== href) return false;
    if (link && dismissLink) {
      const closing = { choice, afterDismissal };
      live.current = closing;
      setEditor(closing);
      // Back or a navigation guard can leave the URL unchanged.
      const settle = () => setEditor((current) => (current.choice === choice && current.afterDismissal ? { choice: current.afterDismissal } : current));
      void Promise.resolve().then(dismissLink).then(settle, settle);
    } else {
      live.current = null;
      setEditor({ choice: { link, manual: null } });
    }
    return true;
  }

  return {
    manual: choice.manual,
    closing: !!editor.afterDismissal,
    open: (manual: T) => setEditor({ choice: { link, manual } }),
    close: () => dismiss(choice),
    // A committed write returns to the list or its read view even if navigation leaves the link in place.
    finish: (read: T | null = null) => dismiss({ link, manual: read }),
  };
}
