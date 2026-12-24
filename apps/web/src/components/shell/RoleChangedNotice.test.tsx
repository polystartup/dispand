// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { forgetReadOnly, noteChangeRefused, noteReadOnly, noteTableRefused, roleKey } from "../../lib/role-change.ts";
import type { Workspace } from "../../lib/workspace.tsx";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { useWorkspaces } = await import("../../lib/workspace.tsx");
const { renderWorkspaceRouter, workspaceA } = await import("../../test/workspace-router.tsx");

afterEach(() => {
  cleanup();
  forgetReadOnly();
  vi.resetAllMocks();
});

const member: Workspace = { ...workspaceA, role: "member" };
const readOnlyRefusal = () => new ORPCError("FORBIDDEN", { data: { key: "workspace.readOnly" } });
const here = roleKey("user_a", "ws_a");
const lost = "Your role in Alpha changed to Read-only. Your last change was not saved.";
const changed = "Your role in Alpha changed. Reload to see what you can do now.";
/** A refused change, as the API link then the page's mutations hear of it. */
const refuseChange = () => {
  const error = readOnlyRefusal();
  noteReadOnly(error, here);
  noteChangeRefused(error);
};
function Page() {
  const { current } = useWorkspaces();
  return <textarea aria-label="Draft" defaultValue={current?.role} />;
}

test("a change refused as read-only says the role changed and keeps the page and its edit, with no navigation", async () => {
  const router = await renderWorkspaceRouter([member], "/", Page);
  const navigate = vi.spyOn(router, "navigate");
  const draft = screen.getByLabelText<HTMLTextAreaElement>("Draft");
  draft.value = "my unsaved edit";
  await act(async () => refuseChange());
  const notice = screen.getByRole("status");
  expect(notice.textContent).toContain(lost);
  expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  expect(screen.getByLabelText("Draft")).toBe(draft);
  expect(draft.value).toBe("my unsaved edit");
  // The shell still holds the role it opened with, so nothing around the page moves.
  expect(navigate).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe("/");
});

test("a person who already reads, or another refusal, says nothing", async () => {
  await renderWorkspaceRouter([{ ...workspaceA, role: "reader" }], "/", Page);
  await act(async () => noteReadOnly(readOnlyRefusal(), here));
  await act(async () => noteReadOnly(new ORPCError("FORBIDDEN", { data: { key: "other" } }), here));
  expect(screen.queryByRole("status")).toBeNull();
});

test("a refusal in another workspace says nothing here", async () => {
  await renderWorkspaceRouter([member], "/", Page);
  await act(async () => noteReadOnly(readOnlyRefusal(), roleKey("user_a", "ws_other")));
  expect(screen.queryByRole("status")).toBeNull();
});

test("a role read as different on a later navigation is said, not applied", async () => {
  const workspaces = [member];
  const router = await renderWorkspaceRouter(workspaces, "/", Page);
  workspaces[0] = { ...member, role: "manager" };
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.getByRole("status").textContent).toContain(changed);
  expect(screen.getByLabelText<HTMLTextAreaElement>("Draft").value).toBe("member");
});

test("a refused read, and a role read as Read-only on a later navigation, never say that a change was lost", async () => {
  const workspaces = [member];
  const router = await renderWorkspaceRouter(workspaces, "/", Page);
  await act(async () => noteReadOnly(readOnlyRefusal(), here));
  expect(screen.getByRole("status").textContent).toContain(changed);
  workspaces[0] = { ...member, role: "reader" };
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.getByRole("status").textContent).toContain(changed);
  // A change refused after that was lost.
  await act(async () => refuseChange());
  expect(screen.getByRole("status").textContent).toContain(lost);
});

test("someone else signing in on the same tab isn't told of a role that isn't theirs", async () => {
  const viewer = { id: "user_a" };
  const router = await renderWorkspaceRouter([member], "/", Page, undefined, viewer);
  await act(async () => refuseChange());
  viewer.id = "user_b";
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.queryByRole("status")).toBeNull();
});

test("the notice goes once the role is read as given back", async () => {
  const workspaces = [member];
  const router = await renderWorkspaceRouter(workspaces, "/", Page);
  await act(async () => refuseChange());
  workspaces[0] = { ...member };
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.queryByRole("status")).toBeNull();
});

test("a role the person changed themselves is applied at the next read, with no notice", async () => {
  function Transfer() {
    const { current, applyRoles } = useWorkspaces();
    return <button onClick={applyRoles}>{current?.role}</button>;
  }
  const workspaces: Workspace[] = [workspaceA];
  const router = await renderWorkspaceRouter(workspaces, "/", Transfer);
  await act(async () => screen.getByRole("button", { name: "owner" }).click());
  workspaces[0] = member;
  await act(async () => {
    await router.navigate({ to: "/help" });
  });
  expect(screen.getByRole("button", { name: "member" })).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

test("only the Reload button takes taps, so the notice leaves a panel's Close and the text outside taps alone; it is announced politely, once", async () => {
  await renderWorkspaceRouter([member], "/", Page);
  await act(async () => refuseChange());
  const notice = screen.getByRole("status");
  expect(notice.className).toContain("pointer-events-none");
  expect(notice.className).not.toContain("pointer-events-auto");
  expect(screen.getByRole("button", { name: "Reload" }).className).toContain("pointer-events-auto");
  expect(notice.getAttribute("aria-live")).toBe("polite");
  expect(notice.querySelectorAll("[aria-live],[role=status],[role=alert]")).toHaveLength(0);
});

const refuseTable = (key = here) => act(async () => noteTableRefused(new ORPCError("NOT_FOUND"), ["tables", "get"], key));

test("a manager whose table is refused has their role read again: a member now, they are told, and the page stays as it is", async () => {
  fake.workspace.mine.mockResolvedValue([member]);
  await renderWorkspaceRouter([{ ...workspaceA, role: "manager" }], "/", Page);
  await refuseTable();
  expect(fake.workspace.mine).toHaveBeenCalledOnce();
  expect(screen.getByRole("status").textContent).toContain(changed);
  expect((screen.getByLabelText("Draft") as HTMLTextAreaElement).value).toBe("manager");
});

test("a table refused to a manager who still is one, elsewhere, or to a member, says nothing", async () => {
  const manager: Workspace = { ...workspaceA, role: "manager" };
  fake.workspace.mine.mockResolvedValue([manager]);
  await renderWorkspaceRouter([manager], "/", Page);
  await refuseTable(roleKey("user_a", "ws_other"));
  expect(fake.workspace.mine).not.toHaveBeenCalled();
  await refuseTable();
  expect(fake.workspace.mine).toHaveBeenCalledOnce();
  expect(screen.queryByRole("status")).toBeNull();
  cleanup();
  fake.workspace.mine.mockClear();
  await renderWorkspaceRouter([member], "/", Page);
  await refuseTable();
  expect(fake.workspace.mine).not.toHaveBeenCalled();
});
