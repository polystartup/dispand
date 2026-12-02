import { lazyRouteComponent as routerLazyRouteComponent } from "@tanstack/react-router";
import { failUnlessLeaving } from "./chunk-reload.ts";

export * from "@tanstack/react-router";

/**
 * The router's `lazyRouteComponent`, which reloads the page when a route's module fails to load (a deploy removed
 * it), except while the page is being left (`failUnlessLeaving`). The router has no option for it: route files get
 * this one in its place (`vite.config.ts`).
 */
export const lazyRouteComponent = ((importer: () => Promise<Record<string, unknown>>, exportName?: string) =>
  routerLazyRouteComponent(() => importer().catch(failUnlessLeaving), exportName)) as typeof routerLazyRouteComponent;
