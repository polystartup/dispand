// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ retainSearchParams: () => () => ({}), useNavigate: () => vi.fn() }));
const { fake } = await import("../../test/fake-api.ts");
const { cloudHarness, runnerRow } = await import("../../test/fixtures.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");
const { HarnessSheet } = await import("./HarnessSheet.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const harness = { id: "harness_1", type: "cli", name: "Claude", kind: "claude-code", runnerId: "runner_1", permissionMode: "bypassPermissions" };

test("HarnessSheet › a runner whose Claude Code is too old says so, and what to do", () => {
  fake.harnesses.models.mockResolvedValue([]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HarnessSheet harness={harness as never} runners={[{ ...runnerRow(), clis: { claude: "2.1.0" } }]} onClose={() => {}} onSaved={() => {}} />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/^Claude Code 2\.1\.0 is too old to run Jobs or chats: update it to 2\.1\.\d+ or later/)).toBeTruthy();
});

test.each([
  ["claude-code", "anthropic", "Claude Code 2.1.248"],
  ["codex", "openai", "Codex 0.174.0"],
] as const)("HarnessSheet › a container runner without %s's key asks for the %s key, never a sign-in in the container", (kind, provider, version) => {
  fake.harnesses.models.mockResolvedValue([]);
  const shown = (modelKeys: ("anthropic" | "openai")[]) => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet
          harness={{ ...harness, kind, permissionMode: "default" } as never}
          runners={[{ ...runnerRow(), clis: { sandboxed: true, claude: "2.1.248", codex: { version: "0.174.0", signedIn: true }, modelKeys } }]}
          onClose={() => {}}
          onSaved={() => {}}
        />
      </QueryClientProvider>,
    );
    const text = document.body.textContent;
    cleanup();
    return text;
  };
  const without = shown([provider === "openai" ? "anthropic" : "openai"]);
  expect(without).toContain(version);
  expect(without).toContain(`sudo docker exec -it dispand-runner dispand-runner model-key ${provider} && sudo docker restart dispand-runner`);
  expect(without).toContain("If `npx dispand runner` made this runner in a VM, run it inside that VM");
  expect(without).not.toMatch(/signed in|codex login/);
  expect(shown([provider])).not.toContain("model-key");
});

test("HarnessSheet › the bypass hint follows the runner's kind: none in the container, the bare install's opt-in, or both", () => {
  fake.harnesses.models.mockResolvedValue([]);
  for (const [kind, shown] of [
    ["container", null],
    ["bare", "On the runner machine, set allowBypass to true in ~/.config/dispand-runner/config.json"],
    ["unknown", "A container runner allows it. On a runner installed with install.sh, set allowBypass to true"],
  ] as const) {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={harness as never} runners={[runnerRow({ kind })]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>,
    );
    const hint = screen.queryByText(/allowBypass/)?.textContent;
    if (shown) expect(hint).toContain(shown);
    else expect(hint).toBeUndefined();
    expect(document.body.textContent).not.toContain("/var/lib/dispand-runner");
    cleanup();
  }
});

test("HarnessSheet › an existing OpenAI-compatible harness can be marked as not charging", async () => {
  const local = cloudHarness({
    id: "harness_local",
    name: "Local",
    kind: "openai-compatible",
    model: "qwen",
    baseUrl: "http://localhost:8080/v1",
    apiKeySet: false,
  });
  fake.spending.prices.mockResolvedValue([
    {
      id: "harness_local",
      name: "Local",
      kind: "openai-compatible",
      models: [
        {
          model: "qwen",
          rates: { input: 60_000_000, output: 270_000_000, cacheRead: 6_000_000, cacheWrite: 60_000_000 },
          set: false,
          free: false,
          notSet: true,
        },
      ],
    },
  ]);
  fake.harnesses.update.mockResolvedValue(local);
  const onSaved = vi.fn();
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "manager", permissions: permissionsAt("manager") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={local} runners={[]} onClose={() => {}} onSaved={onSaved} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("radio", { name: "This endpoint doesn’t charge" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(local, false));
  expect(fake.spending.setPrice).toHaveBeenCalledWith({ harnessId: "harness_local", model: "qwen", price: { free: true } });
});

test.each(["fast", "opus"])("HarnessSheet › Codex saves the listed or typed CLI model %s and its supported mode", async (savedModel) => {
  const mine = { ...harness, permissionMode: "plan" };
  const runner = { ...runnerRow(), clis: { sandboxed: true, claude: "2.1.0", codex: { version: "0.5.0", signedIn: true } } };
  fake.harnesses.models.mockResolvedValue([{ id: "fast", label: "Fast", efforts: ["low"] }]);
  fake.harnesses.update.mockResolvedValue(mine as never);
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HarnessSheet harness={mine as never} runners={[runner]} onClose={onClose} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("Name"));
  await user.type(screen.getByLabelText("Name"), "Reviewer");
  await user.click(screen.getByRole("combobox", { name: "CLI" }));
  await user.click(await screen.findByRole("option", { name: "Codex" }));
  await user.click(screen.getByRole("button", { name: /^Default model/ }));
  await user.click(screen.getByRole("button", { name: "High" }));
  await user.click(await screen.findByRole("button", { name: "Fast" }));
  expect(screen.queryByRole("button", { name: "High" })).toBeNull();
  expect(screen.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Low" }));
  if (savedModel === "opus") {
    await user.click(screen.getByRole("button", { name: "Custom model…" }));
    const model = screen.getByLabelText("Model ID");
    await user.clear(model);
    // Enter applies the id and sends nothing.
    await user.type(model, " opus {Enter}");
    expect(fake.harnesses.update).not.toHaveBeenCalled();
  }
  // Escape closes the popup alone, and the button says the choice, listed or not.
  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /^Default model/ }).textContent).toBe(`${savedModel === "fast" ? "Fast" : "opus"} · Low`);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(fake.harnesses.update.mock.calls[0]?.[0]).toEqual({
    type: "cli",
    name: "Reviewer",
    runnerId: "runner_1",
    model: savedModel,
    effort: "low",
    kind: "codex",
    permissionMode: "default",
    id: "harness_1",
  });
});

const codexRunner = { ...runnerRow(), clis: { sandboxed: true, codex: { version: "0.5.0", signedIn: true } } };

test("HarnessSheet › a new CLI harness is saved at once: no plugin waits for it", async () => {
  const { onSaved, saved } = await createCodex(codexRunner);
  expect(fake.harnesses.create.mock.calls[0]![0]).not.toHaveProperty("access");
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
});

test("HarnessSheet › a CLI harness on a Private runner is Private: that runner serves only its owner's own work", async () => {
  await createCodex({ ...codexRunner, access: "private" as const, mine: true });
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "private", runnerId: "runner_1" });
});

async function createCodex(runner: typeof codexRunner) {
  const saved = {
    id: "harness_new",
    access: "workspace" as const,
    mine: true,
    paused: false,
    type: "cli" as const,
    name: "Codex",
    kind: "codex" as const,
    runnerId: "runner_1",
    permissionMode: "default" as const,
  };
  fake.harnesses.models.mockResolvedValue([]);
  fake.harnesses.create.mockResolvedValue(saved);
  const onSaved = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <HarnessSheet runners={[runner]} onClose={() => {}} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^CLI/ }));
  await user.type(screen.getByLabelText("Name"), "Codex");
  await user.click(screen.getByRole("combobox", { name: "CLI" }));
  await user.click(await screen.findByRole("option", { name: "Codex" }));
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  await user.click(await screen.findByRole("option", { name: /Workstation/ }));
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await waitFor(() => expect(fake.harnesses.create).toHaveBeenCalled());
  return { onSaved, saved };
}
