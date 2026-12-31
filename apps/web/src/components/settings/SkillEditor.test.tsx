// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { SkillEditor } = await import("./SkillEditor.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const pkg = {
  packageId: "pkg_1",
  name: "writing",
  description: "House style.",
  builtIn: false,
  access: "workspace" as const,
  plugin: null,
  skills: [],
  requiredTools: [],
};
const saved = (instructions: string, revision: string) => ({ ...pkg, files: [], removed: [], skillMd: null, instructions, revision });
const instructions = () => screen.findByLabelText<HTMLTextAreaElement>("Instructions");

/** Opens the editor; the function it returns closes it, its query client kept as the page keeps it. */
function open(client = createQueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <SkillEditor pkg={pkg} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return { client, close: unmount };
}

test("a skill opened again starts from its text as it is now, or says it couldn't be read", async () => {
  fake.skills.get.mockResolvedValue(saved("Old", "r1"));
  const { client, close } = open();
  expect((await instructions()).value).toBe("Old");
  close();
  await act(() => new Promise((resolve) => setTimeout(resolve)));
  fake.skills.get.mockResolvedValue(saved("New from Stem", "r2"));
  const again = open(client);
  expect((await instructions()).value).toBe("New from Stem");
  again.close();
  await act(() => new Promise((resolve) => setTimeout(resolve)));
  fake.skills.get.mockRejectedValue(new Error("offline"));
  open(client);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByLabelText("Instructions")).toBeNull();
});

test("a skill rewritten while it is edited keeps what is typed, and is saved as the revision it was opened at", async () => {
  fake.skills.get.mockResolvedValue(saved("Old", "r1"));
  fake.skills.update.mockRejectedValue(Object.assign(new Error("This skill changed."), { code: "CONFLICT" }));
  const { client } = open();
  const user = userEvent.setup();
  await user.type(await instructions(), " and mine");
  fake.skills.get.mockResolvedValue(saved("New from Stem", "r2"));
  await act(() => client.invalidateQueries());
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.skills.update.mock.calls[0]![0]).toMatchObject({ instructions: "Old and mine", revision: "r1" });
  expect((await screen.findByRole("alert")).textContent).toBe("This skill changed.");
  expect((await instructions()).value).toBe("Old and mine");
});
