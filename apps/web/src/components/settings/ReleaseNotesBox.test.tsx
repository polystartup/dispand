// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { ReleaseNotesBox } = await import("./ReleaseNotesBox.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const mount = (manages: boolean) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReleaseNotesBox manages={manages} />
    </QueryClientProvider>,
  );

test("a manager ticks the box, which then says who turned it on; a member only reads that it is on", async () => {
  fake.plugins.releaseNotes.mockResolvedValue({ by: null });
  fake.plugins.setReleaseNotes.mockResolvedValue({ on: true });
  mount(true);
  const box = await screen.findByRole("checkbox", { name: /Stem reads release notes/ });
  expect((box as HTMLInputElement).checked).toBe(false);
  fake.plugins.releaseNotes.mockResolvedValue({ by: { id: "ada", name: "Ada" } });
  await userEvent.click(box);
  expect(fake.plugins.setReleaseNotes.mock.calls[0]![0]).toEqual({ on: true });
  expect(await screen.findByText("Turned on by Ada.")).toBeTruthy();
  cleanup();
  mount(false);
  expect(await screen.findByText("Stem reads release notes.")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test("on a CLI harness the box can't be ticked, and says why", async () => {
  fake.plugins.releaseNotes.mockResolvedValue({ by: null, cloudOnly: "Claude" });
  mount(true);
  const box = await screen.findByRole("checkbox", { name: /Stem reads release notes/ });
  expect((box as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByText("Needs a cloud harness: Stem runs on Claude. Change it in Stem settings.")).toBeTruthy();
});
