// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("./UserMenu.tsx", () => ({ UserMenu: () => null }));
// What a provider link came back with: nothing here, as no router renders this test.
vi.mock("../../lib/link-return.ts", () => ({ useLinkReturn: () => undefined }));
const { fake } = await import("../../test/fake-api.ts");
const { forgetHandover, noteHandover } = await import("../../lib/handover-notice.ts");
const { NoWorkspace } = await import("./NoWorkspace.tsx");

afterEach(() => {
  cleanup();
  forgetHandover();
  vi.resetAllMocks();
});

const user = { name: "Ada", email: "ada@example.com", language: null };
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NoWorkspace user={user} />
    </QueryClientProvider>,
  );

test("NoWorkspace › says who the person made owner when that left them with no workspace, and takes the focus", async () => {
  fake.workspace.contacts.mockResolvedValue([{ organizationId: "o", organizationName: "Northwind", owner: { name: "Sam", email: "sam@example.com" } }]);
  noteHandover("Sam");
  show();
  const said = await screen.findByRole("status");
  expect(said.textContent).toBe("Sam now owns the organization.");
  expect(document.activeElement).toBe(said);
});

test("NoWorkspace › says nothing of a handover that didn't happen", async () => {
  fake.workspace.contacts.mockResolvedValue([]);
  show();
  await screen.findByText("You don't belong to any organization. Ask the person who invited you for a new invitation.");
  expect(screen.queryByRole("status")).toBeNull();
});
