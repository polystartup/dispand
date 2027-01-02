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
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "manager", permissions: permissionsAt("manager") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={mine as never} runners={[runner]} onClose={onClose} onSaved={onSaved} />
      </QueryClientProvider>
    </WorkspaceScope>,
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

test("HarnessSheet › a new CLI harness is saved at once: no plugin waits for it, the workspace's for a manager by default", async () => {
  const { onSaved, saved } = await createCodex(codexRunner);
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "workspace" });
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
});

test("HarnessSheet › a CLI harness on a Private runner is Private: that runner serves only its owner's own work", async () => {
  await createCodex({ ...codexRunner, access: "private" as const, mine: true });
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "private", runnerId: "runner_1" });
});

test("HarnessSheet › a member adds their own Private CLI harness, Default only on the workspace's runner", async () => {
  await createCodex(codexRunner, "member", async (user) => {
    expect(screen.getByText(/It will be Private: it serves only your own work/)).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Everyone in/ })).toBeNull();
    expect(screen.getByText(/Wider modes need the “Manage harnesses and model keys” permission/)).toBeTruthy();
    await user.click(screen.getByRole("combobox", { name: "Permissions" }));
    expect((await screen.findByRole("option", { name: /Bypass/ })).getAttribute("aria-disabled")).toBe("true");
    await user.keyboard("{Escape}");
  });
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "private", permissionMode: "default" });
});

test("HarnessSheet › a member reads a Workspace harness without changing it: no field to edit, no Save or Delete", async () => {
  const shared = { ...harness, access: "workspace" as const, mine: false, paused: false, permissionMode: "default" as const };
  fake.harnesses.models.mockResolvedValue([]);
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={shared as never} runners={[codexRunner]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect(await screen.findByText(/Only someone with Manage harnesses and model keys changes it/)).toBeTruthy();
  expect(screen.getByLabelText("Name").matches(":disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
});

test("HarnessSheet › a member's wider mode on their own Private runner goes back to Default on the workspace's runner; another person's Private runner isn't offered", async () => {
  const own = { ...codexRunner, id: "runner_own", name: "My laptop", access: "private" as const, mine: true };
  const pats = { ...codexRunner, id: "runner_pat", name: "Pat's laptop", access: "private" as const, mine: false };
  fake.harnesses.models.mockResolvedValue([]);
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet type="cli" runners={[codexRunner, own, pats]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: "CLI" }));
  await user.click(await screen.findByRole("option", { name: "Codex" }));
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  expect((await screen.findByRole("option", { name: /Pat's laptop/ })).getAttribute("aria-disabled")).toBe("true");
  await user.click(screen.getByRole("option", { name: /My laptop/ }));
  await user.click(screen.getByRole("combobox", { name: "Permissions" }));
  await user.click(await screen.findByRole("option", { name: /Bypass/ }));
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  await user.click(await screen.findByRole("option", { name: /Workstation/ }));
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Permissions" }).textContent).toContain("Ask before acting"));
});

test("HarnessSheet › Stem's CLI harness is the workspace's: no choice, and no Private runner", async () => {
  const own = { ...codexRunner, id: "runner_own", name: "My laptop", access: "private" as const, mine: true };
  fake.harnesses.models.mockResolvedValue([]);
  fake.harnesses.create.mockResolvedValue({ id: "h", type: "cli" } as never);
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet type="cli" forStem runners={[codexRunner, own]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  expect(screen.queryByText("Who it serves")).toBeNull();
  await user.type(screen.getByLabelText("Name"), "Codex");
  await user.click(screen.getByRole("combobox", { name: "CLI" }));
  await user.click(await screen.findByRole("option", { name: "Codex" }));
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  expect((await screen.findByRole("option", { name: /My laptop/ })).getAttribute("aria-disabled")).toBe("true");
  await user.click(screen.getByRole("option", { name: /Workstation/ }));
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await waitFor(() => expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "workspace" }));
});

test("HarnessSheet › a Private runner it was handed, as one just connected, saves no Stem harness", async () => {
  const own = { ...codexRunner, id: "runner_own", name: "My laptop", access: "private" as const, mine: true, clis: { claude: "2.1.0" } };
  fake.harnesses.models.mockResolvedValue([]);
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet type="cli" forStem runnerId="runner_own" runners={[own]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  await userEvent.setup().type(screen.getByLabelText("Name"), "Claude");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create harness" }).disabled).toBe(true);
});

test("HarnessSheet › its owner, without Manage harnesses, can't save a key at its own address, and can still delete it", async () => {
  const own = cloudHarness({ id: "harness_own", kind: "openai-compatible", baseUrl: "https://models.example.com/v1", access: "private", mine: true });
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet harness={own} runners={[]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  expect(await screen.findByText(/A key at its own address takes Manage harnesses/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
});

async function createCodex(
  runner: typeof codexRunner,
  role: "manager" | "member" = "manager",
  before?: (user: ReturnType<typeof userEvent.setup>) => Promise<void>,
) {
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
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet runners={[runner]} onClose={() => {}} onSaved={onSaved} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^CLI/ }));
  await user.type(screen.getByLabelText("Name"), "Codex");
  await user.click(screen.getByRole("combobox", { name: "CLI" }));
  await user.click(await screen.findByRole("option", { name: "Codex" }));
  await user.click(screen.getByRole("combobox", { name: "Runner" }));
  await user.click(await screen.findByRole("option", { name: /Workstation/ }));
  await before?.(user);
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await waitFor(() => expect(fake.harnesses.create).toHaveBeenCalled());
  return { onSaved, saved };
}

test("HarnessSheet › a member's new key goes to Anthropic or OpenAI: a server address of their own takes Manage harnesses", async () => {
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: permissionsAt("member") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet runners={[]} onClose={() => {}} onSaved={() => {}} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Cloud/ }));
  await user.click(screen.getByRole("combobox", { name: "Provider" }));
  expect(await screen.findByRole("option", { name: "Anthropic" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: /compatible/ })).toBeNull();
});
