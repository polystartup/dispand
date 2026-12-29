// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { ORPCError } from "@orpc/client";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { workspaceHeaders, setWorkspace } from "../../lib/api.ts";
import { type Workspace, WorkspaceScope, workspaceSearch } from "../../lib/workspace.tsx";
import { failing } from "../../shell/fixture.tsx";
import { renderWorkspaceRouter, workspaceA, workspaceB } from "../../test/workspace-router.tsx";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async (original) => ({
  ...(await original<typeof import("../../lib/api.ts")>()),
  api: (await import("../../test/fake-api.ts")).fake,
}));
const { create } = (await import("../../test/fake-api.ts")).fake.workspace;
const { hasWorkspacePicker, WorkspacePickerDialog, workspaceSwitcherSlot, WorkspaceSwitcherSlot } = await import("./WorkspaceSwitcher.tsx");

vi.mock("../../lib/auth-call.ts", () => ({ saveLastWorkspace: async () => null }));

afterEach(() => {
  cleanup();
  setWorkspace(null);
  create.mockReset();
  failing.workspaceSwitcher = false;
});

const gamma: Workspace = { organizationId: "org_a", workspaceId: "ws_g", name: "Gamma", role: "owner", permissions: permissionsAt("owner") };

test("the shell's switcher shows with a single workspace", async () => {
  await renderWorkspaceRouter([workspaceA], "/", WorkspaceSwitcherSlot);
  expect(await screen.findByText("Fixture switcher in Alpha")).toBeTruthy();
});

test("the shell's create action makes the workspace in the current organization, then opens the app in it", async () => {
  let headers: Record<string, string> = {};
  create.mockImplementation(async () => {
    headers = workspaceHeaders();
    return { organizationId: "org_a", workspaceId: "ws_g" };
  });
  const router = await renderWorkspaceRouter([workspaceA, gamma], "/help?w=ws_a", WorkspaceSwitcherSlot);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Create Gamma" }));
  await act(() => router.load());
  expect(create).toHaveBeenCalledWith({ name: "Gamma" });
  expect(headers).toEqual({ "dispand-organization": "org_a", "dispand-workspace": "ws_a" });
  expect(router.state.location).toMatchObject({ pathname: "/", search: { w: "ws_g" } });
});

test("the shell's create action rejects with the API's refusal and its key", async () => {
  create.mockRejectedValue(new ORPCError("FORBIDDEN", { message: "Limit reached.", data: { key: "workspace.selfHostedLimit" } }));
  await renderWorkspaceRouter([workspaceA], "/", WorkspaceSwitcherSlot);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Create Gamma" }));
  expect((await screen.findByRole("alert")).textContent).toBe("workspace.selfHostedLimit");
});

test("a failing shell switcher shows the public one", async () => {
  failing.workspaceSwitcher = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  await renderWorkspaceRouter([workspaceA, workspaceB], "/?w=ws_a", WorkspaceSwitcherSlot);
  expect(await screen.findByRole("button", { name: "Workspace Alpha, switch workspace" })).toBeTruthy();
  expect(screen.queryByText("Fixture switcher in Alpha")).toBeNull();
});

test("while creating a workspace the picker stays open and rejects another click, then allows dismissal after an error", async () => {
  let rejectCreate!: (reason: unknown) => void;
  create.mockReturnValue(
    new Promise((_resolve, reject) => {
      rejectCreate = reject;
    }),
  );
  const changeOpen = vi.fn();
  const user = userEvent.setup();
  await renderWorkspaceRouter([workspaceA], "/", () => <WorkspacePickerDialog open onOpenChange={changeOpen} />);
  const submit = await screen.findByRole("button", { name: "Create Gamma" });
  await user.click(submit);
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Close" }));
  await user.click(submit);
  expect(changeOpen).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);

  await act(async () => rejectCreate(new ORPCError("CONFLICT", { data: { key: "already-exists" } })));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(changeOpen).toHaveBeenCalledWith(false);
});

test("a shell switcher that fails in a server render renders the public one instead of failing the page", async () => {
  failing.workspaceSwitcher = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const workspaces = [workspaceA, workspaceB];
  const root = createRootRoute({
    ...workspaceSearch,
    component: () => (
      <WorkspaceScope workspaces={workspaces} w={root.useSearch({ select: (search) => search.w })}>
        <Outlet />
      </WorkspaceScope>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/", component: WorkspaceSwitcherSlot })]),
    history: createMemoryHistory({ initialEntries: ["/?w=ws_a"] }),
    isServer: true,
  });
  await router.load();
  const stream = await renderToReadableStream(<RouterProvider router={router} />, { onError: () => {} });
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(html).toContain("Workspace Alpha, switch workspace");
  expect(html).not.toContain("Fixture switcher");
});

test("the account picker renders the shell inside its dialog, including with one workspace", async () => {
  const Standalone = workspaceSwitcherSlot.Component;
  const mode = vi.fn();
  workspaceSwitcherSlot.Component = (props) => {
    mode(props.inPicker);
    return <Standalone {...props} />;
  };
  try {
    expect(hasWorkspacePicker(0)).toBe(false);
    expect(hasWorkspacePicker(1)).toBe(true);
    await renderWorkspaceRouter([workspaceA], "/", () => <WorkspacePickerDialog open onOpenChange={() => {}} />);
    expect(await screen.findByRole("dialog", { name: "Switch workspace" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create Gamma" })).toBeTruthy();
    expect(mode).toHaveBeenCalledWith(true);
  } finally {
    workspaceSwitcherSlot.Component = Standalone;
  }
});
