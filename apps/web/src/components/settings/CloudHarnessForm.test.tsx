// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("@tanstack/react-router", () => ({ retainSearchParams: () => () => ({}), useNavigate: () => vi.fn() }));
const { fake } = await import("../../test/fake-api.ts");
const { cloudHarness } = await import("../../test/fixtures.ts");
const { CloudHarnessForm } = await import("./CloudHarnessForm.tsx");
const { createI18n } = await import("../../lib/i18n.ts");
const { WorkspaceScope } = await import("../../lib/workspace.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function form(harness?: Parameters<typeof CloudHarnessForm>[0]["harness"], language: "en" | "fr" = "en") {
  const onSaved = vi.fn();
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CloudHarnessForm harness={harness} onClose={() => {}} onSaved={onSaved} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return { onSaved, user: userEvent.setup() };
}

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
  await user.type(screen.getByLabelText("Name"), "Claude API");
  await user.type(screen.getByLabelText("API key"), "sk-secret");
  await user.type(screen.getByLabelText("Base URL (optional)"), "not a url");
  await waitFor(() => expect(screen.getByLabelText("Base URL (optional)").getAttribute("aria-invalid")).toBe("true"));
  expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBeNull();
});

test("an address with a user name and password is refused on its field, in the page's language", async () => {
  const { user } = form(undefined, "fr");
  await user.type(screen.getByLabelText("Nom"), "Claude API");
  await user.type(screen.getByLabelText("Clé d’API"), "sk-secret");
  await user.type(screen.getByLabelText("URL de base (facultative)"), "https://me:pw@api.example.com");
  await user.click(screen.getByRole("button", { name: "Créer le harnais" }));
  expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain(
    "Retirez l'identifiant et le mot de passe de l'adresse : la clé a son propre champ.",
  );
  expect(fake.harnesses.create).not.toHaveBeenCalled();
});

type Spending = Awaited<ReturnType<typeof fake.spending.workspace>>;
type Prices = Awaited<ReturnType<typeof fake.spending.prices>>;

/** The workspace's limits as `spending.workspace` reads them, its budget set by a person or not. */
const limits = (budgetSet: boolean, budget: Spending["budget"] = { cents: 5000, period: "month" }): Spending => ({
  timeZone: "UTC",
  timeZoneSet: true,
  budget,
  budgetSet,
  jobLimitCents: 500,
  stem: { cents: 500, period: "day" },
  month: {
    start: new Date("2026-12-01T00:00:00Z"),
    end: new Date("2027-01-01T00:00:00Z"),
    since: null,
    spentMicros: 0,
    estimatedMicros: 0,
    subscriptionMicros: 0,
    limitMicros: budget ? budget.cents * 10_000 : null,
    leftMicros: budget ? budget.cents * 10_000 : null,
    reached: false,
  },
});

/** The form, as opened by a person with `role` in the tab's workspace. */
function formAs(role: "owner" | "member", harness?: Parameters<typeof CloudHarnessForm>[0]["harness"]) {
  const onSaved = vi.fn();
  render(
    <WorkspaceScope workspaces={[{ organizationId: "o", workspaceId: "w", name: "Engineering", role }]} w="w">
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
  await user.type(screen.getByLabelText("Model"), "qwen");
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
  await user.type(screen.getByLabelText("Model"), "qwen");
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
