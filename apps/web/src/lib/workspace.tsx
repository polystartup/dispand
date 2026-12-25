import { QueryClientProvider } from "@tanstack/react-query";
import { retainSearchParams, useNavigate } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { z } from "zod";
import { setWorkspace } from "./api.ts";
import { saveLastWorkspace } from "./auth-call.ts";
import { createQueryClient } from "./query-client.ts";

/** A workspace the person can open, as `workspace.mine` lists it. */
export type Workspace = { organizationId: string; workspaceId: string; name: string; role: "owner" | "manager" | "member" | "reader" };

/** The root route's `?w`, the tab's workspace, kept by every navigation that doesn't name another. */
export const workspaceSearch = {
  validateSearch: z.object({ w: z.string().max(100).optional() }),
  search: { middlewares: [retainSearchParams<{ w?: string }>(["w"])] },
};

/** The tab's workspace: `?w`, then the only entry, then the one the person last worked in, then the first. */
export function resolveWorkspace(w: string | undefined, workspaces: Workspace[], preferred: string | null): Workspace | undefined {
  const named = (id: string | null | undefined) => workspaces.find((x) => x.workspaceId === id);
  return named(w) ?? (workspaces.length === 1 ? workspaces[0] : undefined) ?? named(preferred) ?? workspaces[0];
}

const Current = createContext<{ workspaces: Workspace[]; current: Workspace | undefined }>({ workspaces: [], current: undefined });

/** The person's workspaces and the one this tab works in. */
export const useWorkspaces = () => useContext(Current);

/**
 * Renders the page in the tab's workspace. With several workspaces the tab is pinned in `?w` first
 * (a client navigation, so the server renders nothing until then), and another tab's switch never
 * moves this one. The workspace they work in is saved with their account, for their next sign-in. Each person and workspace gets its own query cache,
 * including when navigation discovers a different session in the same workspace.
 */
export function WorkspaceScope({
  viewerId,
  workspaces,
  lastWorkspaceId = null,
  w,
  children,
}: {
  viewerId?: string;
  workspaces: Workspace[];
  lastWorkspaceId?: string | null;
  w: string | undefined;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const pinned = workspaces.length <= 1 || workspaces.some((x) => x.workspaceId === w);
  const current = pinned ? resolveWorkspace(w, workspaces, null) : undefined;
  // While rendering, so the subtree's first requests already carry it.
  setWorkspace(current ?? null);
  useEffect(() => {
    if (pinned) return;
    const to = resolveWorkspace(w, workspaces, lastWorkspaceId)!.workspaceId;
    void navigate({ to: ".", search: (prev) => ({ ...prev, w: to }), replace: true });
  }, [pinned, w, workspaces, lastWorkspaceId, navigate]);
  const currentId = current?.workspaceId;
  const several = workspaces.length > 1;
  useEffect(() => {
    // With one workspace there is nothing to choose.
    if (!currentId || !several) return;
    // Only from the tab the person looks at, when they open it or come back to it: one that reloads behind it says
    // nothing about where they work. A failed save only costs the next sign-in its shortcut.
    const save = () => {
      if (document.visibilityState === "visible") saveLastWorkspace(currentId).catch(() => {});
    };
    if (currentId !== lastWorkspaceId) save();
    document.addEventListener("visibilitychange", save);
    return () => document.removeEventListener("visibilitychange", save);
  }, [currentId, several, lastWorkspaceId]);
  if (!pinned) return null;
  return (
    <Current.Provider value={{ workspaces, current }}>
      <Queries key={JSON.stringify([viewerId, currentId])}>{children}</Queries>
    </Current.Provider>
  );
}

function Queries({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
