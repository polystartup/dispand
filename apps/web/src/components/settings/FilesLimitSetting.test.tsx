// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { FilesLimitSetting } = await import("./FilesLimitSetting.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("the install's files limit shows and changes in place, from 1 up", async () => {
  fake.workspace.filesLimit.mockResolvedValue({ mib: 10_240 });
  fake.workspace.setFilesLimit.mockResolvedValue({ mib: 500 });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FilesLimitSetting owns />
    </QueryClientProvider>,
  );
  const input = await screen.findByLabelText<HTMLInputElement>("Keep at most");
  expect(input.value).toBe("10240");
  const user = userEvent.setup();
  await user.clear(input);
  await user.type(input, "0");
  expect(screen.getByRole("alert").textContent).toBe("A whole number, 1 or more");
  await user.clear(input);
  await user.type(input, "500");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.workspace.setFilesLimit.mock.calls[0]![0]).toEqual({ mib: 500 });
});

test("anyone but the organization's owner reads the limit as text, with no field to change it", async () => {
  fake.workspace.filesLimit.mockResolvedValue({ mib: 10_240 });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FilesLimitSetting owns={false} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("At most 10,240 MiB of files.")).toBeTruthy();
  expect(screen.queryByLabelText("Keep at most")).toBeNull();
  screen.getByText("The organization's owner changes this.");
});

test("a member reads an organization without a files limit as unlimited, not as 0 MiB", async () => {
  fake.workspace.filesLimit.mockResolvedValue({ mib: null });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FilesLimitSetting owns={false} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("No limit on files.")).toBeTruthy();
});

test("a limit above what the server allows is sent, and the server's reason is shown", async () => {
  fake.workspace.filesLimit.mockResolvedValue({ mib: 10_240 });
  fake.workspace.setFilesLimit.mockRejectedValue(Object.assign(new Error("The files limit is at most 10240 MiB."), { code: "BAD_REQUEST" }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <FilesLimitSetting owns />
    </QueryClientProvider>,
  );
  const input = await screen.findByLabelText<HTMLInputElement>("Keep at most");
  const user = userEvent.setup();
  await user.clear(input);
  await user.type(input, "2000000");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.workspace.setFilesLimit.mock.calls[0]![0]).toEqual({ mib: 2_000_000 });
  expect((await screen.findByRole("alert")).textContent).toBe("The files limit is at most 10240 MiB.");
});
