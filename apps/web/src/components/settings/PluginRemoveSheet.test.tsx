// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { type Message, say } from "@dispand/domain/messages/index.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { PluginRemoveSheet } = await import("./PluginRemoveSheet.tsx");
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const element = (
  kind: "agent" | "skill" | "tool",
  id: string,
  name: string,
  more: { reasons?: Message[]; needs?: string[]; keepOnly?: Message | null } = {},
) => ({ key: `${kind}:${id}`, kind, id, name, reasons: [] as Message[], needs: [] as string[], keepOnly: null as Message | null, ...more });
const preview = {
  elements: [element("agent", "a1", "Writer"), element("skill", "s1", "Writing skills"), element("tool", "t1", "Document search")],
  reviewed: "r".repeat(64),
};

async function mount(data = preview) {
  fake.plugins.uninstallPreview.mockResolvedValue(data);
  fake.plugins.uninstall.mockResolvedValue(undefined);
  const close = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <PluginRemoveSheet id="plugin_1" name="Writing kit" onClose={close} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove plugin" })).toHaveProperty("disabled", false));
  return close;
}

test("a plugin nothing uses is removed whole, with no question and no choice to send", async () => {
  const close = await mount();
  expect(screen.getByText("Nothing of it is in use: its 3 elements go with it.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Remove plugin" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(fake.plugins.uninstall).toHaveBeenCalledWith({ id: "plugin_1", reviewed: preview.reviewed, choices: {} }, expect.anything());
});

test("an agent in use starts kept with what it needs, and the choices made are what is sent", async () => {
  const writer = element("agent", "a1", "Writer", { reasons: [say("plugins.reason.job")], needs: ["skill:s1", "tool:t1"] });
  await mount({ ...preview, elements: [writer, preview.elements[1]!, preview.elements[2]!] });
  expect(screen.getByRole("group", { name: "Writer" }).textContent).toContain("It has a Job running or waiting");
  expect(screen.getByRole("group", { name: "Writing skills" }).textContent).toContain("Needed by Writer if you keep it");
  // The tool is force deleted: stated, so the kept agent loses it.
  const tool = screen.getByRole("group", { name: "Document search" });
  await userEvent.click(within(tool).getByRole("radio", { name: "Delete" }));
  expect(tool.textContent).toContain("takes it off the agents and skills that use it");
  await userEvent.click(screen.getByRole("button", { name: "Remove plugin" }));
  await waitFor(() =>
    expect(fake.plugins.uninstall).toHaveBeenCalledWith(
      {
        id: "plugin_1",
        reviewed: preview.reviewed,
        choices: { "agent:a1": "keep", "skill:s1": "keep", "tool:t1": "delete" },
      },
      expect.anything(),
    ),
  );
});

test("a cached removal preview shows no choice before fresh usage is loaded", async () => {
  const { orpc } = await import("../../lib/api.ts");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(orpc.plugins.uninstallPreview.queryOptions({ input: { id: "plugin_1" } }).queryKey, preview);
  let finish!: (value: typeof preview) => void;
  fake.plugins.uninstallPreview.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  fake.harnesses.list.mockResolvedValue([]);
  fake.runners.list.mockResolvedValue([]);
  render(
    <QueryClientProvider client={client}>
      <PluginRemoveSheet id="plugin_1" name="Writing kit" onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.queryByText(/Nothing of it is in use/)).toBeNull();
  finish({
    ...preview,
    elements: [
      element("agent", "a1", "Writer", { reasons: [say("plugins.reason.workflowAgent")], keepOnly: say("plugins.reason.workflowAgent") }),
      preview.elements[1]!,
      preview.elements[2]!,
    ],
  });
  const agent = await screen.findByRole("group", { name: "Writer" });
  expect(agent.textContent).toContain("It stays, as yours.");
  expect(within(agent).queryByRole("radio")).toBeNull();
});
