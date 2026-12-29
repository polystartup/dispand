// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../test/permissions.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({}), fullPath: "/audit" }),
  useNavigate: () => vi.fn(),
}));
const { WorkspaceScope } = await import("../lib/workspace.tsx");
const { Route } = await import("./_app.audit.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function open(role: "manager" | "member") {
  fake.agents.list.mockResolvedValue([]);
  fake.audit.list.mockResolvedValue({ rows: [], next: null });
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <WorkspaceScope workspaces={[{ workspaceId: "w", organizationId: "o", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
}

test("a member who opens the Audit by its address reads that it is the managers', and nothing is asked", () => {
  open("member");
  expect(screen.getByText("Only the workspace’s managers see this page.")).toBeTruthy();
  expect(screen.queryByLabelText("Who")).toBeNull();
  expect(fake.audit.list).not.toHaveBeenCalled();
});

test("a manager gets the filters and the list", async () => {
  open("manager");
  expect(await screen.findByText("Nothing recorded yet")).toBeTruthy();
  expect(screen.getByLabelText("Who")).toBeTruthy();
});
