import { createFileRoute, redirect } from "@tanstack/react-router";
import { NEW_CONVERSATION } from "../lib/chat-sessions-context.ts";
import { resolveWorkspace } from "../lib/workspace.tsx";
import { isReader } from "../lib/roles.ts";

/**
 * The app opens on a new conversation; until the workspace has a Stem, that page is where it is made.
 * A Read-only person has none: they open on Data, in the tab's workspace (`?w`, as `WorkspaceScope` resolves it).
 */
export const Route = createFileRoute("/_app/")({
  beforeLoad: ({ context, search }) => {
    const workspaces = context.auth?.workspaces ?? [];
    const reader = isReader(resolveWorkspace(search.w, workspaces, context.auth?.lastWorkspaceId ?? null)?.role);
    throw redirect(reader ? { to: "/settings/data", replace: true } : { to: "/assistant", search: { run: NEW_CONVERSATION }, replace: true });
  },
});
