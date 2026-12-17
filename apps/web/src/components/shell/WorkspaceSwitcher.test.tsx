// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { setWorkspace, workspaceHeaders } from "../../lib/api.ts";
import { renderWorkspaceRouter, workspaceA, workspaceB } from "../../test/workspace-router.tsx";
import { hasWorkspacePicker, WorkspacePickerDialog, WorkspaceSwitcherSlot } from "./WorkspaceSwitcher.tsx";

vi.mock("../../lib/auth-call.ts", () => ({ saveLastWorkspace: async () => null }));

afterEach(() => {
  cleanup();
  setWorkspace(null);
});

test("WorkspaceSwitcher › one workspace shows no switcher", async () => {
  await renderWorkspaceRouter([workspaceA], "/", () => (
    <>
      <p>Page</p>
      <WorkspaceSwitcherSlot />
    </>
  ));
  await screen.findByText("Page");
  expect(screen.queryByRole("button", { name: /switch workspace/ })).toBeNull();
});

test("WorkspaceSwitcher › two workspaces show it and switching sends the new headers", async () => {
  const user = userEvent.setup();
  const router = await renderWorkspaceRouter([workspaceA, workspaceB], "/help?w=ws_a", WorkspaceSwitcherSlot);
  await user.click(await screen.findByRole("button", { name: "Workspace Alpha, switch workspace" }));
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Alpha", "Beta"]);
  await user.click(screen.getByRole("menuitemradio", { name: "Beta" }));
  await act(() => router.load());
  expect(router.state.location).toMatchObject({ pathname: "/", search: { w: "ws_b" } });
  expect(workspaceHeaders()).toEqual({ "dispand-organization": "org_b", "dispand-workspace": "ws_b" });
  expect(await screen.findByRole("button", { name: "Workspace Beta, switch workspace" })).toBeTruthy();
});

test("WorkspaceSwitcher › no Create workspace action is rendered", async () => {
  const user = userEvent.setup();
  await renderWorkspaceRouter([workspaceA, workspaceB], "/?w=ws_a", WorkspaceSwitcherSlot);
  await user.click(await screen.findByRole("button", { name: /switch workspace/ }));
  expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(screen.queryByText(/create/i)).toBeNull();
});

test("the account picker opens its workspace list, returns focus on Escape, and opens the other workspace on keyboard selection", async () => {
  expect(hasWorkspacePicker(1)).toBe(false);
  expect(hasWorkspacePicker(2)).toBe(true);
  const navigated = vi.fn();
  function Page() {
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={trigger} onClick={() => setOpen(true)}>
          Choose workspace
        </button>
        <WorkspacePickerDialog open={open} onOpenChange={setOpen} returnFocus={() => trigger.current?.focus()} onNavigate={navigated} />
      </>
    );
  }
  const user = userEvent.setup();
  const router = await renderWorkspaceRouter([workspaceA, workspaceB], "/help?w=ws_a", Page);
  const trigger = await screen.findByRole("button", { name: "Choose workspace" });
  await user.click(trigger);
  expect(screen.getByRole("dialog", { name: "Switch workspace" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Alpha" }).getAttribute("aria-current")).toBe("true");
  expect(screen.getByRole("button", { name: "Beta" })).toBeTruthy();
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(navigated).not.toHaveBeenCalled();

  await user.click(trigger);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Alpha" }));
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Beta" }));
  await user.keyboard("{Enter}");
  await vi.waitFor(() => expect(router.state.location).toMatchObject({ pathname: "/", search: { w: "ws_b" } }));
  expect(workspaceHeaders()).toEqual({ "dispand-organization": "org_b", "dispand-workspace": "ws_b" });
  expect(navigated).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});
