import { useEffect } from "react";

/**
 * Marks the page hydrated (`data-hydrated`, which the end-to-end tests wait on: `e2e/hydrated.ts`). Called by each route
 * component under the root, or by the one component it renders: the router hydrates them in a Suspense boundary of their
 * own, after the root, and a parent's effect runs after its children's, so the page's handlers (a shortcut's listener,
 * say) are attached by then.
 */
export function useHydratedMark() {
  useEffect(() => {
    document.documentElement.dataset.hydrated = "";
  }, []);
}
