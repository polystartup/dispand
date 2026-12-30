// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import type { Permission } from "../../lib/workspace.tsx";

// The line above a page whose powers take permissions: shown to whoever holds one of them, whatever their role.

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
let held: Permission[] = [];
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "member", permissions: held } }),
}));
vi.mock("../../lib/ask-agent.ts", () => ({ useAskForPage: () => vi.fn() }));
vi.mock("../ArtifactFrame.tsx", () => ({ ArtifactFrame: () => null }));
const { BuiltPage } = await import("./BuiltPage.tsx");

afterEach(cleanup);

const line = "This page uses your permissions.";
const shown = (permissions: Permission[]) => {
  held = permissions;
  render(
    <QueryClientProvider client={createQueryClient()}>
      <BuiltPage
        page={{ id: "page_1", title: "Audit", edits: true }}
        latest={{ version: 1, code: "", tableGone: false, permissions: ["audit"] }}
        heading={() => null}
      />
    </QueryClientProvider>,
  );
  return screen.queryByText(line);
};

test("a member who holds a permission the page's powers take is told the page uses it", () => {
  expect(shown(["audit"])).toBeTruthy();
});

test("someone who holds none of them isn't, another permission held or not", () => {
  expect(shown(["budgets"])).toBeNull();
  cleanup();
  expect(shown([])).toBeNull();
});
