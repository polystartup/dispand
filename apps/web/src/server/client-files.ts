import type { ServerMiddleware } from "srvx";
import { staticMiddleware } from "srvx/static";

/**
 * The built client files in `dir`. Vite names each file under `/assets/` by its content, so one never changes under its
 * name: browsers keep it for a year. A name that is gone (after an update) falls through to the app, uncached. Every
 * other file (the HTML, the service worker, the manifest, the icons) keeps its name across updates: asked for each time.
 */
export function clientFiles(dir: string): ServerMiddleware[] {
  const hashed = staticMiddleware({ dir, maxAge: 31_536_000, immutable: true });
  return [(request, next) => (new URL(request.url).pathname.startsWith("/assets/") ? hashed(request, next) : next()), staticMiddleware({ dir })];
}
