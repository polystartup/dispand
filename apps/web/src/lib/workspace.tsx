import { QueryClientProvider } from "@tanstack/react-query";
import { retainSearchParams, useNavigate } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { z } from "zod";
import { api, setWorkspace } from "./api.ts";
import { saveLastWorkspace } from "./auth-call.ts";
import { RoleChangedNotice } from "../components/shell/RoleChangedNotice.tsx";
import { createQueryClient } from "./query-client.ts";
import { forgetReadOnly, onTableRefused, roleKey, useReadOnlyRefused } from "./role-change.ts";
import { managesWorkspace } from "./roles.ts";

/** A workspace permission, as the server decides who holds it. */
export type Permission = Awaited<ReturnType<typeof api.workspace.mine>>[number]["permissions"][number];

/** A workspace the person can open, as `workspace.mine` lists it: their role and the permissions they hold there. */
export type Workspace = {
  organizationId: string;
  workspaceId: string;
  name: string;
  role: "owner" | "manager" | "member" | "reader";
  permissions: Permission[];
};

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

/**
 * `applyRoles`: the person changed their own roles, so the next read of them applies at once, with no notice.
 * `followPermissions`: what the person holds in the tab's workspace now, as the server just said: the page follows it at once.
 */
type Scope = { workspaces: Workspace[]; current: Workspace | undefined; applyRoles: () => void; followPermissions: (permissions: Permission[]) => void };
const Current = createContext<Scope>({ workspaces: [], current: undefined, applyRoles: () => {}, followPermissions: () => {} });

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
  const read = pinned ? resolveWorkspace(w, workspaces, null) : undefined;
  // The role and permissions the shell opened with: a role read later (a navigation) or refused (a read-only answer) changes the page only once it is
  // reloaded. Permissions follow what the server pushes (`followPermissions`): a team's change takes nothing a reload would give back.
  const [held, setHeld] = useState<Record<string, Pick<Workspace, "role" | "permissions">>>({});
  // The workspaces as read before the person changed their own roles (`applyRoles`): the next read is held anew.
  const [before, setBefore] = useState<Workspace[]>();
  const key = roleKey(viewerId, read?.workspaceId);
  // What the server last pushed in this workspace (the shell's stream restarts with another). The setter never changes, so the stream that calls it stays open.
  const [pushed, setPushed] = useState<Permission[]>();
  const [pushedFor, setPushedFor] = useState(key);
  const [followPermissions] = useState(() => (permissions: Permission[]) => setPushed((was) => (String(was) === String(permissions) ? was : permissions)));
  if (pushedFor !== key) {
    setPushedFor(key);
    setPushed(undefined);
  }
  if (before && workspaces !== before) {
    setBefore(undefined);
    setPushed(undefined);
    setHeld(read ? { [key]: { role: read.role, permissions: read.permissions } } : {});
  } else if (read && !(key in held)) setHeld({ ...held, [key]: { role: read.role, permissions: read.permissions } });
  const current = read && { ...read, ...held[key], ...(pushed && { permissions: pushed }) };
  const refused = useReadOnlyRefused(key);
  // The role read again after a table was refused, until the workspaces are read anew.
  const [again, setAgain] = useState<{ since: Workspace[]; key: string; role: Workspace["role"] }>();
  const reread = again?.since === workspaces && again.key === key ? again.role : undefined;
  const nowRole = !read || !current ? undefined : read.role !== current.role ? read.role : refused ? "reader" : (reread ?? current.role);
  // A table only managers open is refused to a former manager as one that isn't there: only their role says why.
  const manager = managesWorkspace(current?.role);
  const readId = read?.workspaceId;
  useEffect(() => {
    if (!manager) return;
    return onTableRefused((whose) => {
      if (whose !== key) return;
      // A failed read says nothing: the next refusal asks again.
      api.workspace.mine().then(
        (mine) => {
          const role = mine.find((x) => x.workspaceId === readId)?.role;
          if (role) setAgain({ since: workspaces, key, role });
        },
        () => {},
      );
    });
  }, [manager, key, readId, workspaces]);
  // A role read after the refusal says it was given back.
  useEffect(() => {
    if (read && read.role !== "reader") forgetReadOnly(key);
  }, [read, key]);
  // While rendering, so the subtree's first requests already carry it.
  setWorkspace(current ? { ...current, viewerId } : null);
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
    <Current.Provider value={{ workspaces, current, applyRoles: () => setBefore(workspaces), followPermissions }}>
      <Queries key={JSON.stringify([viewerId, currentId])}>{children}</Queries>
      {current && nowRole && nowRole !== current.role && <RoleChangedNotice workspace={current.name} lost={refused === "change"} />}
    </Current.Provider>
  );
}

function Queries({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
