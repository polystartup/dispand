import { beforeEach, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({ needsSetup: false, user: null as Record<string, unknown> | null }));
vi.mock("@tanstack/react-start/server", () => ({ getRequestHeaders: () => ({}), setResponseHeader: () => {} }));
vi.mock("./app.ts", () => ({
  getApp: async () => ({
    auth: { api: { getSession: async () => ({ headers: new Headers(), response: state.user && { user: state.user } }) } },
  }),
}));
vi.mock("@orpc/server", async (original) => ({
  ...(await original<typeof import("@orpc/server")>()),
  call: async (_procedure: unknown, _input: unknown, { path }: { path: string[] }) =>
    path[0] === "auth" ? { needsSetup: state.needsSetup, enrollsAccounts: false } : [],
}));
const { authState } = await import("./auth-state.ts");

const ada = { id: "u_ada", name: "Ada", email: "ada@example.com", language: null };
beforeEach(() => {
  state.needsSetup = false;
  state.user = null;
});

test("the page gets the workspace the signed-in person last worked in, or none before they chose one", async () => {
  state.user = { ...ada, lastWorkspaceId: "ws_b" };
  expect(await authState()).toMatchObject({ user: ada, lastWorkspaceId: "ws_b" });
  state.user = ada;
  expect(await authState()).toMatchObject({ user: ada, lastWorkspaceId: null });
});

test("signed out, and before setup, there is no last workspace", async () => {
  expect(await authState()).toMatchObject({ user: null, lastWorkspaceId: null });
  state.needsSetup = true;
  expect(await authState()).toMatchObject({ needsSetup: true, user: null, lastWorkspaceId: null });
});
