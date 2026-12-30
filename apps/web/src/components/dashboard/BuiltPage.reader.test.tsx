// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { PageCall } from "../../lib/page-calls.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "o", workspaceId: "w", name: "W", role: "reader", permissions: permissionsAt("reader") },
  }),
}));
vi.mock("../../lib/ask-agent.ts", () => ({ useAskForPage: () => vi.fn() }));
// The frame that runs the page's code: here, only the way its calls take.
let ask!: (call: PageCall) => Promise<unknown>;
vi.mock("../ArtifactFrame.tsx", () => ({ ArtifactFrame: ({ onCall }: { onCall: typeof ask }) => ((ask = onCall), null) }));
const { BuiltPage } = await import("./BuiltPage.tsx");

afterEach(cleanup);

test("a Read-only person is told so when their page's change is refused for it, not when a call fails otherwise", async () => {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <BuiltPage page={{ id: "page_1", title: "Refunds", edits: false }} latest={{ version: 1, code: "", tableGone: false }} heading={() => null} />
    </QueryClientProvider>,
  );
  const fails = async (error: Error) => {
    fake.pages.use.mockRejectedValue(error);
    await act(() => expect(ask({ name: "rows_create", arguments: {} })).rejects.toBe(error));
  };
  await fails(new TypeError("Failed to fetch"));
  await fails(new ORPCError("CONFLICT", { data: { key: "pages.newVersion" } }));
  expect(screen.queryByRole("status")).toBeNull();
  await fails(new ORPCError("FORBIDDEN", { data: { key: "workspace.readOnly" } }));
  expect(screen.getByRole("status").textContent).toBe("You have read-only access, so you can’t change this.");
});

test("a page that uses a table only managers open says so and runs no code", () => {
  ask = undefined as never;
  render(
    <QueryClientProvider client={createQueryClient()}>
      <BuiltPage
        page={{ id: "page_1", title: "Payroll", edits: false }}
        latest={{ version: 1, code: "", tableGone: false, managersOnly: true }}
        heading={() => null}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("This page uses a table only managers can open.")).toBeTruthy();
  expect(ask).toBeUndefined();
});

/** The page as each read of it gives it, over one mount. */
function shown(first: Parameters<typeof BuiltPage>[0]["latest"]) {
  const client = createQueryClient();
  const view = (latest: typeof first) => (
    <QueryClientProvider client={client}>
      <BuiltPage page={{ id: "page_1", title: "Payroll", edits: false }} latest={latest} heading={() => null} />
    </QueryClientProvider>
  );
  ask = undefined as never;
  const { rerender } = render(view(first));
  return (latest: typeof first) => {
    ask = undefined as never;
    rerender(view(latest));
  };
}
const closedLine = "This page uses a table only managers can open.";
const open = { version: 1, code: "<p>", tableGone: false };
const closed = { version: 1, code: "", tableGone: false, managersOnly: true as const };

test("an open page stops running once its table is for managers only, and runs again once the table reopens", () => {
  const read = shown(open);
  expect(ask).toBeTruthy();
  read(closed);
  expect(screen.getByText(closedLine)).toBeTruthy();
  expect(ask).toBeUndefined();
  read(open);
  expect(screen.queryByText(closedLine)).toBeNull();
  expect(ask).toBeTruthy();
});

test("a page closed since stays closed while a newer version waits for its reader", () => {
  const read = shown(open);
  read(closed);
  read({ ...open, version: 2 });
  expect(screen.getByText(closedLine)).toBeTruthy();
  expect(ask).toBeUndefined();
});

test("a page whose table was deleted says that alone", () => {
  shown({ ...closed, tableGone: true });
  expect(screen.queryByText(closedLine)).toBeNull();
  expect(screen.getAllByRole("status")).toHaveLength(1);
  expect(ask).toBeUndefined();
});
