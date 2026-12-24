// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { forgetReadOnly, noteReadOnly } from "../../lib/role-change.ts";
import { useWorkspaces, type Workspace } from "../../lib/workspace.tsx";
import { renderWorkspaceRouter, workspaceA } from "../../test/workspace-router.tsx";

afterEach(() => {
  cleanup();
  forgetReadOnly();
});

const member: Workspace = { ...workspaceA, role: "member" };
const readOnlyRefusal = () => new ORPCError("FORBIDDEN", { data: { key: "workspace.readOnly" } });
function Page() {
  const { current } = useWorkspaces();
  return <textarea aria-label="Draft" defaultValue={current?.role} />;
}

test("a call refused as read-only says the role changed and keeps the page and its edit, with no navigation", async () => {
  const router = await renderWorkspaceRouter([member], "/", Page);
  const navigate = vi.spyOn(router, "navigate");
  const draft = screen.getByLabelText<HTMLTextAreaElement>("Draft");
  draft.value = "my unsaved edit";
  await act(async () => noteReadOnly(readOnlyRefusal(), "ws_a"));
  const notice = screen.getByRole("status");
  expect(notice.textContent).toContain("Your role in Alpha changed to Read-only. Your last change was not saved.");
  expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  expect(screen.getByLabelText("Draft")).toBe(draft);
  expect(draft.value).toBe("my unsaved edit");
  // The shell still holds the role it opened with, so nothing around the page moves.
  expect(navigate).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/");
});

test("a person who already reads, or another refusal, says nothing", async () => {
  await renderWorkspaceRouter([{ ...workspaceA, role: "reader" }], "/", Page);
  await act(async () => noteReadOnly(readOnlyRefusal(), "ws_a"));
  await act(async () => noteReadOnly(new ORPCError("FORBIDDEN", { data: { key: "other" } }), "ws_a"));
  expect(screen.queryByRole("status")).toBeNull();
});

test("a refusal in another workspace says nothing here", async () => {
  await renderWorkspaceRouter([member], "/", Page);
  await act(async () => noteReadOnly(readOnlyRefusal(), "ws_other"));
  expect(screen.queryByRole("status")).toBeNull();
});

test("a role read as different on a later navigation is said, not applied", async () => {
  const workspaces = [member];
  const router = await renderWorkspaceRouter(workspaces, "/", Page);
  workspaces[0] = { ...member, role: "manager" };
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.getByRole("status").textContent).toContain("Your role in Alpha changed. Reload to see what you can do now.");
  expect(screen.getByLabelText<HTMLTextAreaElement>("Draft").value).toBe("member");
});

test("a role read as Read-only on a later navigation is said with its loss", async () => {
  const workspaces = [member];
  const router = await renderWorkspaceRouter(workspaces, "/", Page);
  workspaces[0] = { ...member, role: "reader" };
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.getByRole("status").textContent).toContain("changed to Read-only. Your last change was not saved.");
});
