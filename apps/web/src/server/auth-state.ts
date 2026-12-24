import { getRequestHeaders, setResponseHeader } from "@tanstack/react-start/server";
import { resolveLanguage } from "../lib/i18n.ts";
import { BUILD_ID } from "./build-id.ts";

/**
 * Setup and session state, used by the route guards (on the server and on navigation), and the
 * page's language: the user's saved one, else the browser's (`Accept-Language`).
 */
export async function authState() {
  const { getApp } = await import("./app.ts");
  const app = await getApp();
  const { auth } = app;
  const { router } = await import("@dispand/domain");
  const { call } = await import("@orpc/server");
  const headers = new Headers(getRequestHeaders());
  const { needsSetup, enrollsAccounts, providers } = await call(router.auth.status, undefined, {
    context: { ...app, headers, resHeaders: new Headers() },
    // Its name, for its span: a call in process has no path of its own.
    path: ["auth", "status"],
  });
  const acceptLanguage = headers.get("accept-language");
  if (needsSetup)
    return {
      needsSetup,
      enrollsAccounts,
      providers,
      user: null,
      workspaces: [],
      lastWorkspaceId: null,
      language: resolveLanguage(null, acceptLanguage),
      build: BUILD_ID,
    };
  const { headers: fresh, response: session } = await auth.api.getSession({ headers, returnHeaders: true });
  // A refreshed session cookie has to reach the browser.
  const cookies = fresh.getSetCookie();
  if (cookies.length) setResponseHeader("set-cookie", cookies);
  const language = session?.user.language ?? null;
  // Read on every navigation, so a workspace the person joined or left shows up on the next one.
  const workspaces = session
    ? await call(router.workspace.mine, undefined, { context: { ...app, headers, resHeaders: new Headers() }, path: ["workspace", "mine"] })
    : [];
  return {
    needsSetup,
    enrollsAccounts,
    providers,
    user: session ? { id: session.user.id, name: session.user.name, email: session.user.email, language } : null,
    workspaces,
    lastWorkspaceId: session?.user.lastWorkspaceId ?? null,
    language: resolveLanguage(language, acceptLanguage),
    build: BUILD_ID,
  };
}
