// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PluginSkillSheet } = await import("./PluginSkillSheet.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const pkg = {
  packageId: "pkg_1",
  name: "review",
  description: "Reviews.",
  builtIn: false,
  access: "workspace" as const,
  plugin: { id: "plugin_1", name: "law-firm" },
  skills: [],
  requiredTools: [],
};
const detail = (revision: string) => ({
  ...pkg,
  files: [{ path: "review/notes.md", size: 3, overridden: null }],
  removed: [],
  skillMd: null,
  instructions: null,
  revision,
});

function open() {
  fake.plugins.conflicts.mockResolvedValue([]);
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PluginSkillSheet pkg={pkg} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const content = () => screen.findByLabelText<HTMLTextAreaElement>("Content");

test("a file is saved as the revision it was opened at, and a refusal says why and keeps what is typed", async () => {
  fake.skills.get.mockResolvedValue(detail("r1"));
  // Changed between the list and Edit: the file's own read counts.
  fake.skills.readFile.mockResolvedValue({ text: "Old", revision: "r2" });
  fake.skills.setFile.mockRejectedValue(Object.assign(new Error("This skill changed."), { code: "CONFLICT" }));
  const user = open();
  await user.click(await screen.findByRole("button", { name: "Edit review/notes.md" }));
  await user.type(await content(), " and mine");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect((await screen.findByRole("alert")).textContent).toBe("This skill changed.");
  expect(fake.skills.setFile.mock.calls[0]![0]).toEqual({ packageId: "pkg_1", path: "review/notes.md", base64: btoa("Old and mine"), revision: "r2" });
  expect((await content()).value).toBe("Old and mine");
});

test("a new file refused because the skill changed can be added again from the skill as it is then", async () => {
  fake.skills.get.mockResolvedValueOnce(detail("r1")).mockResolvedValue(detail("r2"));
  fake.skills.setFile.mockRejectedValueOnce(Object.assign(new Error("This skill changed."), { code: "CONFLICT" }));
  const user = open();
  const add = async () => {
    await user.click(await screen.findByRole("button", { name: "Add a file" }));
    await user.type(screen.getByLabelText("Path"), "review/new.md");
    await user.type(await content(), "Mine");
    await user.click(screen.getByRole("button", { name: "Save" }));
  };
  await add();
  expect((await screen.findByRole("alert")).textContent).toBe("This skill changed.");
  await waitFor(() => expect(fake.skills.get).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await add();
  await waitFor(() => expect(fake.skills.setFile).toHaveBeenCalledTimes(2));
  expect(fake.skills.setFile.mock.calls.map(([sent]) => (sent as { revision?: string }).revision)).toEqual(["r1", "r2"]);
});
