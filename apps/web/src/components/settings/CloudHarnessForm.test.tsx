// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ retainSearchParams: () => () => ({}), useNavigate: () => vi.fn() }));
const { fake } = await import("../../test/fake-api.ts");
const { cloudHarness, limits } = await import("../../test/fixtures.ts");
const { CloudHarnessForm } = await import("./CloudHarnessForm.tsx");
const { HarnessSheet } = await import("./HarnessSheet.tsx");
const { presetName } = await import("./cloud-harness-input.ts");
const { createI18n } = await import("../../lib/i18n.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");

type Prices = Awaited<ReturnType<typeof fake.spending.prices>>;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function form(harness?: Parameters<typeof CloudHarnessForm>[0]["harness"], language: "en" | "fr" = "en") {
  const onSaved = vi.fn();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      {/* Manage harnesses alone: a server address of their own, and no budget to ask. */}
      <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "member", permissions: ["harnesses"] }]} w="w">
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <CloudHarnessForm harness={harness} onClose={() => {}} onSaved={onSaved} />
        </QueryClientProvider>
      </WorkspaceScope>
    </I18nextProvider>,
  );
  return { onSaved, user: userEvent.setup() };
}

/** The picker's "Custom model…": typed, applied, and the popup closed. */
async function typeModel(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(screen.getByRole("button", { name: /^Default model/ }));
  await user.click(screen.getByRole("button", { name: "Custom model…" }));
  await user.type(screen.getByLabelText("Model ID"), `${id}{Enter}`);
  await user.keyboard("{Escape}");
}

test("the model button says it is required before any submit", () => {
  form();
  const described = screen
    .getByRole("button", { name: /^Default model/ })
    .getAttribute("aria-describedby")!
    .split(" ");
  expect(described.map((id) => document.getElementById(id)?.textContent)).toContain("Required");
});

test("a refused field says why on the field, and nothing is sent", async () => {
  const { user } = form();
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  const name = screen.getByLabelText("Name");
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(name.getAttribute("aria-describedby")).toBeTruthy();
  expect(screen.getByLabelText("API key").getAttribute("aria-invalid")).toBe("true");
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("An API key is required.");
  expect(fake.harnesses.create).not.toHaveBeenCalled();
  // The error goes as the field is put right.
  await user.type(name, "Claude API");
  await waitFor(() => expect(name.getAttribute("aria-invalid")).toBeNull());
});

test("the reasons are in the page's language", async () => {
  const { user } = form(undefined, "fr");
  await user.click(screen.getByRole("button", { name: "Créer le harnais" }));
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("Saisissez un nom de 100 caractères au plus.");
});

test("a saved harness whose key was removed says so where its owner types a new one", async () => {
  form(cloudHarness({ apiKeySet: false }));
  expect(screen.getByText("It has no key, so it can't run: type your key to use it again.")).toBeTruthy();
  expect(screen.getByLabelText("API key").getAttribute("aria-required")).toBe("true");
});

test("a saved key is kept only for the address it was saved for", async () => {
  const { user } = form(cloudHarness({ baseUrl: "https://proxy.example.com", apiKeySet: true }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.queryAllByRole("alert")).toEqual([]);
  expect(fake.harnesses.update).toHaveBeenCalledTimes(1);
  vi.resetAllMocks();
  await user.clear(screen.getByLabelText("Base URL (optional)"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByLabelText("API key").getAttribute("aria-invalid")).toBe("true");
  expect(fake.harnesses.update).not.toHaveBeenCalled();
});

test("a submit sent twice before the first answers creates one harness", async () => {
  const saved = cloudHarness({ id: "harness_2", name: "Claude API" });
  let answer: (harness: typeof saved) => void = () => {};
  fake.harnesses.create.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const { user, onSaved } = form();
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.type(screen.getByLabelText("API key"), "sk-secret");
  const save = screen.getByRole("button", { name: "Create harness" });
  await user.click(save);
  await user.type(screen.getByLabelText("Name"), "{Enter}");
  await user.click(save);
  expect(fake.harnesses.create).toHaveBeenCalledTimes(1);
  expect(fake.harnesses.create).toHaveBeenCalledWith(
    expect.objectContaining({ type: "cloud", kind: "anthropic", name: "Claude API", apiKey: "sk-secret", model: "claude-opus-5-5" }),
    expect.anything(),
  );
  answer(saved);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
});

test("a second submit while the first is saving is not sent", async () => {
  const saved = cloudHarness({ id: "harness_2", name: "Claude API" });
  fake.harnesses.create.mockResolvedValue(saved);
  const { user, onSaved } = form();
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.type(screen.getByLabelText("API key"), "sk-secret");
  const element = screen.getByRole("button", { name: "Create harness" }).closest("form")!;
  // In one tick, before the first save has started writing.
  fireEvent.submit(element);
  fireEvent.submit(element);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.harnesses.create).toHaveBeenCalledTimes(1);
});

test("a malformed address with a key entered is an error on its field, not a crash", async () => {
  const { user } = form();
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await user.type(screen.getByLabelText("Name"), "Local");
  await user.click(screen.getByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("API key (optional)"), "sk-secret");
  await user.type(screen.getByLabelText("Base URL"), "not a url");
  await waitFor(() => expect(screen.getByLabelText("Base URL").getAttribute("aria-invalid")).toBe("true"));
  expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBeNull();
});

test("an address with a user name and password is refused on its field, in the page's language", async () => {
  const { user } = form(undefined, "fr");
  await user.type(screen.getByLabelText("Nom"), "Local");
  await user.click(screen.getByLabelText("Fournisseur"));
  await user.click(await screen.findByRole("option", { name: "Compatible OpenAI" }));
  await user.type(screen.getByLabelText("Clé d’API (facultative)"), "sk-secret");
  await user.type(screen.getByLabelText("URL de base"), "https://me:pw@api.example.com");
  await user.click(screen.getByRole("button", { name: "Créer le harnais" }));
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain(
    "Retirez l'identifiant et le mot de passe de l'adresse : la clé a son propre champ.",
  );
  expect(fake.harnesses.create).not.toHaveBeenCalled();
});

/** The form, as opened by a person with `role` in the tab's workspace. */
function formAs(role: "owner" | "member", harness?: Parameters<typeof CloudHarnessForm>[0]["harness"]) {
  const onSaved = vi.fn();
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role, permissions: permissionsAt(role) }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CloudHarnessForm harness={harness} onClose={() => {}} onSaved={onSaved} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  return { onSaved, user: userEvent.setup() };
}

test("CloudHarnessForm › asks for the monthly budget, prefilled with $50, while no person has set or removed it, and saving sets it", async () => {
  fake.spending.workspace.mockResolvedValue(limits(false));
  const saved = cloudHarness({ id: "harness_2" });
  fake.harnesses.create.mockResolvedValue(saved);
  const { user, onSaved } = formAs("owner");
  const budget = await screen.findByRole<HTMLInputElement>("textbox", { name: "Monthly budget for this workspace" });
  expect(budget.value).toBe("50");
  expect(screen.getByText(/^Set to \$50 until you change it\./)).toBeTruthy();
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.type(screen.getByLabelText("API key"), "sk-secret");
  await user.clear(budget);
  await user.type(budget, "80");
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.spending.setBudget).toHaveBeenCalledWith({ scope: "workspace", cents: 8000 });
  cleanup();

  // Once a person set it, or removed it, the form doesn't ask.
  for (const set of [limits(true, { cents: 9000, period: "month" }), limits(true, null)]) {
    fake.spending.workspace.mockResolvedValue(set);
    formAs("owner");
    await vi.waitFor(() => expect(fake.spending.workspace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("textbox", { name: "Monthly budget for this workspace" })).toBeNull();
    cleanup();
    fake.spending.workspace.mockClear();
  }
});

test("CloudHarnessForm › an OpenAI-compatible harness asks for its model's prices, or that it doesn't charge", async () => {
  fake.spending.workspace.mockResolvedValue(limits(true));
  const saved = cloudHarness({ id: "harness_3", kind: "openai-compatible", model: "qwen", baseUrl: "http://localhost:8080/v1", apiKeySet: false });
  fake.harnesses.create.mockResolvedValue(saved);
  const { user, onSaved } = formAs("owner");
  await user.type(screen.getByLabelText("Name"), "Local");
  await user.click(screen.getByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("Base URL"), "http://localhost:8080/v1");
  await typeModel(user, "qwen");
  const choice = screen.getByRole("radiogroup", { name: "Prices of qwen, per million tokens" });
  // Its own prices: each a dollar amount per million tokens.
  await user.click(within(choice).getByRole("radio", { name: "Its own prices" }));
  await user.type(screen.getByRole("textbox", { name: "Input" }), "0.5");
  await user.type(screen.getByRole("textbox", { name: "Output" }), "1,25");
  await user.type(screen.getByRole("textbox", { name: "Cache read" }), "0.05");
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  expect(screen.getByRole("alert").textContent).toBe("Enter each price in dollars, with up to six decimals.");
  expect(fake.harnesses.create).not.toHaveBeenCalled();
  // Or it doesn't charge, which is what is sent.
  await user.click(within(choice).getByRole("radio", { name: "This endpoint doesn’t charge" }));
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.spending.setPrice).toHaveBeenCalledWith({ harnessId: "harness_3", model: "qwen", price: { free: true } });
});

test("CloudHarnessForm › an existing endpoint keeps its prices, sent in millionths of a dollar, and members read them as text", async () => {
  const harness = cloudHarness({ id: "harness_4", kind: "openai-compatible", model: "qwen", baseUrl: "http://localhost:8080/v1", apiKeySet: false });
  const prices: Prices = [
    {
      id: "harness_4",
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
  ];
  fake.spending.prices.mockResolvedValue(prices);
  fake.spending.workspace.mockResolvedValue(limits(true));
  fake.harnesses.update.mockResolvedValue(harness);
  formAs("member", harness);
  expect(await screen.findByText("Price not set: estimated at $60 / $270")).toBeTruthy();
  expect(screen.queryByRole("radiogroup")).toBeNull();
  cleanup();

  const { user, onSaved } = formAs("owner", harness);
  expect(await screen.findByText("Price not set: estimated at $60 / $270")).toBeTruthy();
  await user.click(screen.getByRole("radio", { name: "Its own prices" }));
  for (const [name, value] of [
    ["Input", "0.5"],
    ["Output", "1.25"],
    ["Cache read", "0.05"],
    ["Cache write", "0.625"],
  ] as const)
    await user.type(screen.getByRole("textbox", { name }), value);
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(harness, false));
  expect(fake.spending.setPrice).toHaveBeenCalledWith({
    harnessId: "harness_4",
    model: "qwen",
    price: { input: 500_000, output: 1_250_000, cacheRead: 50_000, cacheWrite: 625_000 },
  });
});

test("CloudHarnessForm › pointed at another address, an endpoint starts again from the list price", async () => {
  const harness = cloudHarness({ id: "harness_5", kind: "openai-compatible", model: "qwen", baseUrl: "http://localhost:8080/v1", apiKeySet: false });
  fake.spending.prices.mockResolvedValue([
    {
      id: "harness_5",
      name: "Local",
      kind: "openai-compatible",
      models: [{ model: "qwen", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, set: true, free: true, notSet: false }],
    },
  ]);
  fake.spending.workspace.mockResolvedValue(limits(true));
  fake.harnesses.update.mockResolvedValue({ ...harness, baseUrl: "https://gateway.example.com/v1" });
  const { user, onSaved } = formAs("owner", harness);
  expect(await screen.findByRole("radio", { name: "This endpoint doesn’t charge", checked: true })).toBeTruthy();
  const address = screen.getByLabelText("Base URL");
  await user.clear(address);
  await user.type(address, "https://gateway.example.com/v1");
  expect(screen.getByRole("radio", { name: "List price", checked: true })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(fake.spending.setPrice).not.toHaveBeenCalled();
});

test("CloudHarnessForm › a harness made before its budget was refused is updated on the next save, never made twice", async () => {
  fake.spending.workspace.mockResolvedValue(limits(false));
  const saved = cloudHarness({ id: "harness_6" });
  fake.harnesses.create.mockResolvedValue(saved);
  fake.harnesses.update.mockResolvedValue(saved);
  fake.spending.setBudget.mockRejectedValueOnce(new Error("Couldn't set the budget."));
  const { user, onSaved } = formAs("owner");
  await screen.findByRole("textbox", { name: "Monthly budget for this workspace" });
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.type(screen.getByLabelText("API key"), "sk-secret");
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(onSaved).not.toHaveBeenCalled();
  // Made as the workspace's: its access stays as it was made, never offered again.
  expect(fake.harnesses.create.mock.calls[0]![0]).toMatchObject({ access: "workspace" });
  expect(screen.getByRole("radio", { name: /Only my own work/ }).matches(":disabled")).toBe(true);
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.harnesses.create).toHaveBeenCalledTimes(1);
  expect(fake.harnesses.update).toHaveBeenCalledWith(expect.objectContaining({ id: "harness_6" }), expect.anything());
});

test("CloudHarnessForm › a price refused once the harness and its budget are written says why, and the next save updates the harness and sends the price again", async () => {
  fake.spending.workspace.mockResolvedValue(limits(false));
  const saved = cloudHarness({ id: "harness_8", kind: "openai-compatible", model: "qwen", baseUrl: "http://localhost:8080/v1", apiKeySet: false });
  fake.harnesses.create.mockResolvedValue(saved);
  fake.harnesses.update.mockResolvedValue(saved);
  let refuse: (e: Error) => void = () => {};
  fake.spending.setPrice.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
  const { user, onSaved } = formAs("owner");
  await screen.findByRole("textbox", { name: "Monthly budget for this workspace" });
  await user.type(screen.getByLabelText("Name"), "Local");
  await user.click(screen.getByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("Base URL"), "http://localhost:8080/v1");
  await typeModel(user, "qwen");
  await user.click(screen.getByRole("radio", { name: "This endpoint doesn’t charge" }));
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Create harness" });
  await user.click(save);
  // The price goes last, once the harness and the budget are written; the form waits for it.
  await vi.waitFor(() => expect(fake.spending.setPrice).toHaveBeenCalledTimes(1));
  const [priceCall] = fake.spending.setPrice.mock.invocationCallOrder;
  expect(fake.harnesses.create.mock.invocationCallOrder[0]).toBeLessThan(priceCall!);
  expect(fake.spending.setBudget.mock.invocationCallOrder[0]).toBeLessThan(priceCall!);
  expect(save.disabled).toBe(true);
  refuse(new Error("Couldn't set the price."));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not save the harness. Check the details and try again.");
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  expect(onSaved).not.toHaveBeenCalled();

  await user.click(save);
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.harnesses.create).toHaveBeenCalledTimes(1);
  expect(fake.harnesses.update).toHaveBeenCalledWith(expect.objectContaining({ id: "harness_8" }), expect.anything());
  expect(fake.spending.setPrice).toHaveBeenCalledTimes(2);
  expect(fake.spending.setPrice).toHaveBeenLastCalledWith({ harnessId: "harness_8", model: "qwen", price: { free: true } });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("CloudHarnessForm › a price chosen for one address isn’t shown or sent for another", async () => {
  const harness = cloudHarness({ id: "harness_7", kind: "openai-compatible", model: "qwen", baseUrl: "http://localhost:8080/v1", apiKeySet: false });
  fake.spending.prices.mockResolvedValue([
    {
      id: "harness_7",
      name: "Local",
      kind: "openai-compatible",
      models: [{ model: "qwen", rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, set: true, free: true, notSet: false }],
    },
  ]);
  fake.spending.workspace.mockResolvedValue(limits(true));
  fake.harnesses.update.mockResolvedValue(harness);
  const { user, onSaved } = formAs("owner", harness);
  await user.click(await screen.findByRole("radio", { name: "Its own prices" }));
  await user.click(screen.getByRole("radio", { name: "This endpoint doesn’t charge" }));
  const address = screen.getByLabelText("Base URL");
  await user.clear(address);
  await user.type(address, "https://gateway.example.com/v1");
  expect(screen.getByRole("radio", { name: "List price", checked: true })).toBeTruthy();
  // Back to the saved address, the choice made for it is there again, and is what saving sends.
  await user.clear(address);
  await user.type(address, "http://localhost:8080/v1");
  expect(screen.getByRole("radio", { name: "This endpoint doesn’t charge", checked: true })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(fake.spending.setPrice).toHaveBeenCalledWith({ harnessId: "harness_7", model: "qwen", price: { free: true } });
});

test("CloudHarnessForm › the base URL shows only for an OpenAI-compatible server, and a hidden one is never sent", async () => {
  fake.harnesses.create.mockResolvedValue(cloudHarness({ id: "harness_9" }));
  const { user, onSaved } = form();
  expect(screen.queryByLabelText(/Base URL/)).toBeNull();
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.click(screen.getByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  await user.type(screen.getByLabelText("Base URL"), "https://llm.example.com/v1");
  await user.click(screen.getByLabelText("Provider"));
  await user.click(await screen.findByRole("option", { name: "Anthropic" }));
  expect(screen.queryByLabelText(/Base URL/)).toBeNull();
  await user.type(screen.getByLabelText("API key"), "sk-ant-secret");
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(fake.harnesses.create.mock.calls[0]![0]).not.toHaveProperty("baseUrl");
});

test("CloudHarnessForm › a saved Anthropic harness keeps showing the address it was saved with", () => {
  form(cloudHarness({ baseUrl: "https://proxy.example.com", apiKeySet: true }));
  expect(screen.getByLabelText<HTMLInputElement>("Base URL (optional)").value).toBe("https://proxy.example.com");
});

/** The "New harness" sheet, opened by a workspace's owner, at its Cloud key step. */
async function keyStep() {
  const onSaved = vi.fn();
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role: "owner", permissions: permissionsAt("owner") }]} w="w">
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <HarnessSheet runners={[]} onClose={() => {}} onSaved={onSaved} />
      </QueryClientProvider>
    </WorkspaceScope>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Cloud/ }));
  return { user, onSaved };
}

test("HarnessSheet › a key starting sk-ant picks Anthropic, which the person can still change, and only OpenAI-compatible asks for a base URL", async () => {
  const { user } = await keyStep();
  const provider = screen.getByLabelText("Provider");
  expect(provider.textContent).toBe("Pick a provider");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next" }).disabled).toBe(true);
  await user.type(screen.getByLabelText("API key"), "sk-ant-api03-secret");
  expect(provider.textContent).toBe("Anthropic");
  const hint = screen.getByText("Picked from your key. Change it if it’s wrong.");
  expect(provider.getAttribute("aria-describedby")).toBe(hint.id);
  expect(screen.queryByLabelText(/Base URL/)).toBeNull();
  // Another key in its place: the provider is the person's to pick again.
  await user.clear(screen.getByLabelText("API key"));
  await user.type(screen.getByLabelText("API key"), "sk-proj-secret");
  expect(provider.textContent).toBe("Pick a provider");
  await user.clear(screen.getByLabelText("API key"));
  await user.type(screen.getByLabelText("API key"), "sk-ant-api03-secret");
  expect(provider.textContent).toBe("Anthropic");
  // The person overrides it, the sk-ant key still there.
  await user.click(provider);
  await user.click(await screen.findByRole("option", { name: "OpenAI" }));
  expect(provider.textContent).toBe("OpenAI");
  expect(screen.queryByText("Picked from your key. Change it if it’s wrong.")).toBeNull();
  expect(screen.queryByLabelText(/Base URL/)).toBeNull();
  await user.click(provider);
  await user.click(await screen.findByRole("option", { name: "OpenAI-compatible" }));
  expect(screen.getByLabelText("Base URL")).toBeTruthy();
  // Once the person picked it, the key no longer changes the provider: it goes where they said.
  await user.clear(screen.getByLabelText("API key (optional)"));
  await user.type(screen.getByLabelText("API key (optional)"), "sk-ant-gateway");
  expect(provider.textContent).toBe("OpenAI-compatible");
});

test("HarnessSheet › Next presets the name, numbered past the workspace's, and the detected model, in the form's field order", async () => {
  fake.spending.workspace.mockResolvedValue(limits(false));
  fake.harnesses.list.mockResolvedValue([cloudHarness({ name: "Anthropic (API)" }), cloudHarness({ id: "harness_2", name: "Anthropic (API) 2" })]);
  fake.harnesses.detect.mockResolvedValue({
    models: [
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
    ],
    model: "claude-opus-5-5",
  });
  const saved = cloudHarness({ id: "harness_3", name: "Anthropic (API) 3" });
  fake.harnesses.create.mockResolvedValue(saved);
  const { user, onSaved } = await keyStep();
  await user.type(screen.getByLabelText("API key"), "sk-ant-api03-secret");
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(fake.harnesses.detect).toHaveBeenCalledWith({ kind: "anthropic", apiKey: "sk-ant-api03-secret" }, expect.anything());
  const name = await screen.findByLabelText<HTMLInputElement>("Name");
  expect(name.value).toBe("Anthropic (API) 3");
  const picker = screen.getByRole("button", { name: /^Default model/ });
  expect(picker.textContent).toBe("Claude Opus 5.5");
  await user.click(picker);
  expect(screen.getByRole("button", { name: "Claude Opus 5.5" }).getAttribute("aria-pressed")).toBe("true");
  await user.keyboard("{Escape}");
  // The key step's list is the form's: the provider isn't asked twice.
  expect(fake.harnesses.models).not.toHaveBeenCalled();
  const order = [
    name,
    screen.getByText("Icon"),
    screen.getByLabelText("Provider"),
    screen.getByLabelText("API key"),
    picker,
    screen.getByLabelText("System prompt"),
    screen.getByLabelText("Max tokens (optional)"),
    await screen.findByRole("textbox", { name: "Monthly budget for this workspace" }),
  ];
  for (let i = 1; i < order.length; i++) expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText("The most tokens the model may write in one answer. Leave empty to set it from the model.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create harness" }));
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved, true));
  expect(fake.harnesses.create).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "anthropic", name: "Anthropic (API) 3", apiKey: "sk-ant-api03-secret", model: "claude-opus-5-5" }),
    expect.anything(),
  );
  expect(fake.spending.setBudget).toHaveBeenCalledWith({ scope: "workspace", cents: 5000 });
});

test("HarnessSheet › a key the provider refuses is said in plain words, and the form opens to fill by hand", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockRejectedValue(Object.assign(new Error("The provider refused the key."), { code: "BAD_REQUEST" }));
  const { user } = await keyStep();
  await user.type(screen.getByLabelText("API key"), "sk-ant-wrong");
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect((await screen.findByRole("status")).textContent).toBe(
    "The provider refused the key. Nothing was filled in: complete the fields yourself, or correct the key.",
  );
  expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("Anthropic (API)");
  expect(screen.getByLabelText<HTMLInputElement>("API key").value).toBe("sk-ant-wrong");
});

test("a new harness is named after its provider, numbered only past a name taken; another server's is left to the person", () => {
  expect(presetName("anthropic", [])).toBe("Anthropic (API)");
  expect(presetName("openai", ["OpenAI (API)", "OpenAI (API) 3"])).toBe("OpenAI (API) 2");
  expect(presetName("openai-compatible", [])).toBe("");
});

test("HarnessSheet › back on the key's provider, the form has the detected model again", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.harnesses.detect.mockResolvedValue({ models: [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }], model: "claude-sonnet-5-5" });
  const { user } = await keyStep();
  await user.type(screen.getByLabelText("API key"), "sk-ant-api03-secret");
  await user.click(screen.getByRole("button", { name: "Next" }));
  for (const name of ["OpenAI", "Anthropic"]) {
    await user.click(await screen.findByLabelText("Provider"));
    await user.click(await screen.findByRole("option", { name }));
  }
  await vi.waitFor(() => expect(screen.getByRole("button", { name: /^Default model/ }).textContent).toBe("Claude Sonnet 5.5"));
  await user.click(screen.getByRole("button", { name: /^Default model/ }));
  expect(screen.getByRole("button", { name: "Claude Sonnet 5.5" }).getAttribute("aria-pressed")).toBe("true");
});
