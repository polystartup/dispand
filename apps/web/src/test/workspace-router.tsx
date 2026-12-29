import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useRouterState } from "@tanstack/react-router";
import { act, render } from "@testing-library/react";
import type { RouteComponent } from "@tanstack/react-router";
import { type Workspace, WorkspaceScope, workspaceSearch } from "../lib/workspace.tsx";
import { permissionsAt } from "./permissions.ts";

export const workspaceA: Workspace = { organizationId: "org_a", workspaceId: "ws_a", name: "Alpha", role: "owner", permissions: permissionsAt("owner") };
export const workspaceB: Workspace = { organizationId: "org_b", workspaceId: "ws_b", name: "Beta", role: "member", permissions: permissionsAt("member") };

/** The app's root (its `?w` search and workspace scope) over `/` and `/help`, each rendering `Page`; `viewer`: who is signed in. */
export async function renderWorkspaceRouter(
  workspaces: Workspace[],
  url: string,
  Page: RouteComponent,
  lastWorkspaceId?: string,
  viewer: { id: string } = { id: "user_a" },
) {
  const root = createRootRoute({
    ...workspaceSearch,
    component: function Root() {
      // Read again on every navigation, as the app's root does: a test may change `workspaces` and `viewer` in place. A new list each time, as there.
      useRouterState({ select: (state) => state.location.pathname });
      return (
        <WorkspaceScope
          viewerId={viewer.id}
          workspaces={[...workspaces]}
          lastWorkspaceId={lastWorkspaceId}
          w={root.useSearch({ select: (search) => search.w })}
        >
          <Outlet />
        </WorkspaceScope>
      );
    },
  });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: Page }),
    createRoute({ getParentRoute: () => root, path: "/help", component: Page }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [url] }) });
  await act(async () => {
    render(<RouterProvider router={router} />);
    await router.load();
  });
  return router;
}
