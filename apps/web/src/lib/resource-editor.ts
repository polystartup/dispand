import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";

/** A search link selects an existing record. A subsequent choice in the list (including Create)
 * wins over that link, even if a refetch later brings its record into the list. */
export function useResourceEditor<T>(link: string | undefined, dismissLink?: () => Promise<void> | void) {
  type Choice = { link?: string; manual?: T | null; closing?: boolean };
  const [choice, setChoice] = useState<Choice>({ link });
  if (choice.link !== link) setChoice({ link });

  const live = useRef<Choice | null>(null);
  useLayoutEffect(() => {
    live.current = choice;
    return () => {
      live.current = null;
    };
  }, [choice]);
  const router = useRouter({ warn: false });
  // Navigation can change the address while the destination is still loading.
  const href = router?.state.location.href;

  return {
    manual: choice.manual,
    closing: !!choice.closing,
    open: (manual: T) => setChoice({ link, manual }),
    close: () => {
      // A save can finish after dismissal, a second editor, a workspace switch or a navigation.
      if (choice.closing || live.current !== choice || (router && router.latestLocation.href !== href)) return false;
      // Keep the linked editor mounted until its URL clears, so a slow navigation cannot discard a new draft.
      if (link && dismissLink) {
        // While the router clears the link, the sheet cannot accept another edit or write.
        const closing = { ...choice, closing: true };
        setChoice(closing);
        // Back or a navigation guard can leave this same editor open.
        const unlock = () => setChoice((current) => (current === closing ? choice : current));
        void Promise.resolve().then(dismissLink).then(unlock, unlock);
      } else {
        live.current = null;
        setChoice({ link, manual: null });
      }
      return true;
    },
  };
}
