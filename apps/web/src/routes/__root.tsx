/// <reference types="vite/client" />
import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import { NewVersionNotice } from "../components/shell/NewVersionNotice.tsx";
import { trackOwnInputs } from "../lib/own-inputs.ts";
import { buildWatch } from "../lib/build-watch.ts";
import { reloadOnStyleError } from "../lib/chunk-reload.ts";
import { createI18n } from "../lib/i18n.ts";
import { WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { themeInitScript } from "../lib/theme.ts";
import { getAuthState } from "../server/session.ts";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  ...workspaceSearch,
  // Once per navigation, for every route: the guards below read it from the context, and the page
  // renders in its language from the first server render on.
  beforeLoad: async () => {
    const auth = await getAuthState();
    // A navigation is a safe moment to reload a tab that is behind the server's build.
    if (typeof window !== "undefined") {
      buildWatch.seen(auth.build);
      buildWatch.atSafeMoment();
    }
    return { auth };
  },
  head: () => ({
    // The page runs under a phone's status bar and home indicator (`viewport-fit=cover`): the sky fills them, and
    // the bars that sit there pad themselves with the safe-area insets. The theme colors are in `Document`.
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black-translucent" },
      { title: "Dispand" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
      { rel: "manifest", href: "/manifest.webmanifest" },
    ],
  }),
  // The shell renders even when the guard failed, so the error shows in a whole page.
  shellComponent: RootShell,
  component: RootComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  // Undefined only when `getAuthState` failed: the error page is in English.
  const language = Route.useRouteContext({ select: (context) => (context as { auth?: { language: "en" | "fr" } }).auth?.language ?? "en" });
  const [i18n] = useState(() => createI18n(language));
  // A new language from the server (a sign-in, a saved choice) after the first render.
  useEffect(() => {
    if (i18n.language !== language) void i18n.changeLanguage(language);
  }, [i18n, language]);
  return (
    <I18nextProvider i18n={i18n}>
      <Document>{children}</Document>
    </I18nextProvider>
  );
}

function Document({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  return (
    <html lang={i18n.language} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        <HeadContent />
        {/* The sky's top (styles.css), one per scheme: `head` keeps only one meta of a name. */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#f1f0ea" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1f2433" />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  useEffect(reloadOnStyleError, []);
  // The app's own clicks and keys, which a page's change of Dispand must not take for a click in the page.
  useEffect(trackOwnInputs, []);
  // The build that served this page, from its first render: later navigations read the server's current one.
  const build = Route.useRouteContext({ select: (context) => context.auth.build });
  const [served] = useState(build);
  useEffect(() => {
    buildWatch.own(served);
    return buildWatch.listen();
  }, [served]);
  const viewerId = Route.useRouteContext({ select: (context) => context.auth.user?.id });
  const workspaces = Route.useRouteContext({ select: (context) => context.auth.workspaces });
  const lastWorkspaceId = Route.useRouteContext({ select: (context) => context.auth.lastWorkspaceId });
  const w = Route.useSearch({ select: (search) => search.w });
  return (
    <WorkspaceScope viewerId={viewerId} workspaces={workspaces} lastWorkspaceId={lastWorkspaceId} w={w}>
      <Outlet />
      <NewVersionNotice />
    </WorkspaceScope>
  );
}
