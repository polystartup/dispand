// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../../lib/query-client.ts";
import type { AccessApi, AccessPreview, AccessRefusal, AccessState, Directory, Item } from "./types.ts";
import { ItemAccess } from "./ItemAccess.tsx";
import { AccessLine, WhoHasAccess } from "./WhoHasAccess.tsx";

const page = { kind: "page" as const, id: "p1" };
const base: AccessState = {
  version: "v1",
  name: "Month-end report",
  owner: { userId: "ana", name: "Ana Diaz" },
  access: "custom",
  settings: ["private", "workspace", "custom"],
  gives: "edit",
  grants: [
    { subject: { teamId: "fin" }, level: "edit" },
    { subject: { userId: "ben" }, level: "view" },
    { subject: { userId: "mia" }, level: "view" },
  ],
  manage: true,
  you: "ana",
  workspace: "Acme Operations",
};
const directory: Directory = {
  people: [
    { userId: "ana", name: "Ana Diaz", readOnly: false },
    { userId: "ben", name: "Ben Okafor", readOnly: false },
    { userId: "cleo", name: "Cleo Ng", readOnly: false },
    { userId: "mia", name: "Mia Chen", readOnly: true },
  ],
  teams: [{ teamId: "fin", name: "Finance", people: ["ana", "ben", "cleo", "dan"] }],
  builtins: [],
};
type Said = Omit<AccessPreview, "kind" | "id" | "version">;
const quiet: Said = {
  losing: { names: [], others: 0 },
  using: { names: [], restricted: 0 },
  stopChanging: 0,
  selfLosesManage: false,
  privateTo: null,
  refused: null,
  notes: {},
};
/** The server's check, as it answers: one item per change, the first saying `said`, each its own version, new at each check. */
let checks = 0;
const answer =
  (said: Partial<Said> = {}): AccessApi["preview"] =>
  async (change) => {
    const n = ++checks;
    return {
      items: [change, ...(change.with ? [change.with] : [])].map((c, i) => ({
        ...quiet,
        ...(i === 0 ? said : {}),
        kind: c.kind,
        id: c.id,
        version: `${c.id}-check${n}`,
      })),
    };
  };
const refusal: AccessRefusal = {
  people: { names: ["Ben Okafor", "Cleo Ng"], others: 10 },
  missing: [{ userId: "ben" }, { userId: "cleo" }],
  items: [{ kind: "table", id: "t1", name: "Payroll", manage: true, manager: null }],
  restricted: 0,
  fit: { access: "custom", grants: [{ subject: { teamId: "fin" }, level: "edit" }] },
};

function fakeApi(state: AccessState = base): { [K in keyof AccessApi]: ReturnType<typeof vi.fn<AccessApi[K]>> } {
  return {
    get: vi.fn<AccessApi["get"]>().mockResolvedValue(state),
    directory: vi.fn<AccessApi["directory"]>().mockResolvedValue(directory),
    preview: vi.fn<AccessApi["preview"]>().mockImplementation(answer()),
    set: vi.fn<AccessApi["set"]>().mockResolvedValue({ version: "v2" }),
  };
}

function open(api: AccessApi, item: Item = page) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WhoHasAccess item={item} api={api} onClose={onClose} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  return { onClose, onSaved, client };
}

const list = () => screen.findByRole("list", { name: "Who has access" });

afterEach(cleanup);

test("a Custom list puts the owner first, then teams and people with their levels; a read-only person shows Can view as text", async () => {
  open(fakeApi());
  expect(await screen.findByRole("heading", { name: "Who has access to Month-end report" })).toBeTruthy();
  expect(screen.getByRole("radio", { name: /Custom/ })).toHaveProperty("checked", true);
  const rows = within(await list()).getAllByRole("listitem");
  expect(within(rows[0]!).getByText("Owner")).toBeTruthy();
  expect(within(rows[0]!).getByText("you")).toBeTruthy();
  expect(await within(rows[1]!).findByText("Finance · 4 people")).toBeTruthy();
  expect(within(rows[2]!).getByText("Can edit through Finance")).toBeTruthy();
  expect(within(rows[3]!).getByText("Read-only: can view at most")).toBeTruthy();
  expect(within(rows[3]!).getByText("Can view")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Access for Mia Chen" })).toBeNull();
  expect(screen.getByRole("combobox", { name: "Access for Ben Okafor" })).toBeTruthy();
  expect(screen.getByText(/Who else sees it: Admins and people who oversee private items/)).toBeTruthy();
});

test("focus opens on the option chosen, and Save waits for a change", async () => {
  open(fakeApi());
  const custom = await screen.findByRole("radio", { name: /Custom/ });
  await waitFor(() => expect(document.activeElement).toBe(custom));
  expect(screen.getByRole("button", { name: "Save access" })).toHaveProperty("disabled", true);
});

test("Workspace says what it gives this kind: edit a page, which read-only people only view; use an account", async () => {
  open(fakeApi({ ...base, access: "workspace", grants: [] }));
  expect(await screen.findByText("Everyone in Acme Operations can edit it. Read-only people can only view it.")).toBeTruthy();
  cleanup();
  open(fakeApi({ ...base, access: "workspace", grants: [], gives: "view" }), { kind: "account", id: "a1" });
  expect(await screen.findByText("Everyone in Acme Operations can use it.")).toBeTruthy();
});

test("Private reads Only you for the owner and names the owner for anyone else", async () => {
  open(fakeApi({ ...base, access: "private", grants: [] }));
  expect(await screen.findByText(/^Only you\. People who oversee the workspace/)).toBeTruthy();
  cleanup();
  open(fakeApi({ ...base, access: "private", grants: [], you: "ben" }));
  expect(await screen.findByText("Only Ana Diaz, its owner.")).toBeTruthy();
});

test("someone who may not change it sees the access, with no Save", async () => {
  open(fakeApi({ ...base, manage: false, you: "ben" }));
  await list();
  expect(screen.getByRole("radio", { name: /Private/ }).matches(":disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Save access" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Add a person or a team" })).toBeNull();
});

test("the field adds a person at Can view, and says when nobody matches", async () => {
  const api = fakeApi();
  const { onSaved } = open(api);
  await list();
  const field = await screen.findByRole("combobox", { name: "Add a person or a team" });
  await userEvent.type(field, "zed");
  expect(screen.getByText("No person or team matches “zed”.")).toBeTruthy();
  await userEvent.clear(field);
  await userEvent.type(field, "cle{Enter}");
  expect(await screen.findByRole("combobox", { name: "Access for Cleo Ng" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  await waitFor(() => expect(api.set).toHaveBeenCalled());
  expect(api.set.mock.calls[0]![0].grants).toContainEqual({ subject: { userId: "cleo" }, level: "view" });
  expect(onSaved).toHaveBeenCalledWith("Access to Month-end report saved.");
});

test("the field offers a read-only person for a page, which they may view, never for an agent, which they don't use", async () => {
  for (const [item, offered] of [
    [page, true],
    [{ kind: "agent", id: "agent_1" }, false],
  ] as const) {
    open(fakeApi({ ...base, grants: [] }), item);
    const field = await screen.findByRole("combobox", { name: "Add a person or a team" });
    await userEvent.type(field, "mi");
    expect(!!screen.queryByRole("option", { name: /Mia Chen/ }), item.kind).toBe(offered);
    cleanup();
  }
});

test("Custom with only the owner says so, and Remove takes a line off", async () => {
  open(fakeApi({ ...base, grants: [{ subject: { userId: "ben" }, level: "view" }] }));
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  expect(screen.getByText("Only you so far. Add a person or a team, or choose Private.")).toBeTruthy();
});

test("narrowing says who loses access and what stops for them, naming only what the reader can open", async () => {
  const api = fakeApi();
  api.preview.mockImplementation(
    answer({ losing: { names: ["Ben Okafor", "Cleo Ng"], others: 9 }, using: { names: ["Month-end assistant"], restricted: 1 }, stopChanging: 2 }),
  );
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  expect(await screen.findByText("Ben Okafor, Cleo Ng and 9 others will lose access.")).toBeTruthy();
  expect(
    screen.getByText(
      "Month-end assistant and a restricted item use Month-end report and are open to people who will lose access. They will stop for those people.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("2 agents and workflows will stop changing Month-end report, for everyone.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save access" })).toHaveProperty("disabled", false);
});

test("around a built-in team, who loses access is counted, never named", async () => {
  const api = fakeApi();
  api.preview.mockImplementation(answer({ losing: { names: [], others: 3 } }));
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  expect(await screen.findByText("3 people will lose access.")).toBeTruthy();
});

test("taking away one's own manage right is said before saving", async () => {
  const api = fakeApi({ ...base, you: "ben", grants: [{ subject: { userId: "ben" }, level: "manage" }] });
  api.preview.mockImplementation(answer({ selfLosesManage: true }));
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  expect(await screen.findByText("You won’t be able to change this again.")).toBeTruthy();
});

test("Make it mine shows to someone who manages but doesn't own it, and saves with the change", async () => {
  const api = fakeApi({ ...base, you: "ben", grants: [{ subject: { userId: "ben" }, level: "manage" }] });
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Make it mine" }));
  expect(screen.getByText("You will own Month-end report. Ana Diaz keeps only what the list gives them.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  await waitFor(() => expect(api.set).toHaveBeenCalledWith(expect.objectContaining({ takeOver: true })));
  // Checked as it is saved: what taking it over does is in the check the save's version comes from.
  expect(api.preview).toHaveBeenLastCalledWith(expect.objectContaining({ takeOver: true }));
});

test("a refused save says why and that nothing was saved; changing this page's access applies the list that fits", async () => {
  const api = fakeApi();
  api.set.mockResolvedValueOnce({ refused: refusal });
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  const alert = await screen.findByRole("alertdialog", { name: "Some people who can view this page can’t open Payroll" });
  expect(within(alert).getByText(/^Ben Okafor, Cleo Ng and 10 others\./)).toBeTruthy();
  expect(within(alert).getByText(/Nothing was saved\./)).toBeTruthy();
  expect(within(alert).getByRole("button", { name: "Give them access to Payroll" })).toBeTruthy();
  await userEvent.click(within(alert).getByRole("button", { name: "Change who can view this page" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("radio", { name: /Custom/ })).toHaveProperty("checked", true);
  expect(screen.queryByRole("combobox", { name: "Access for Ben Okafor" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save access" })));
});

test("a refused save offers no list that fits when the item can't be Custom, and Cancel takes the focus", async () => {
  const api = fakeApi({ ...base, access: "private", grants: [], settings: ["private", "workspace"] });
  api.set.mockResolvedValueOnce({ refused: refusal });
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  const alert = await screen.findByRole("alertdialog", { name: "Some people who can view this page can’t open Payroll" });
  expect(within(alert).queryByRole("button", { name: "Change who can view this page" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(within(alert).getByRole("button", { name: "Cancel" })));
});

test("without the right on the other item, the refusal says whom to ask instead of offering it", async () => {
  const api = fakeApi();
  api.set.mockResolvedValueOnce({ refused: { ...refusal, items: [{ ...refusal.items[0]!, manage: false, manager: "Ana Diaz" }] } });
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  const alert = await screen.findByRole("alertdialog");
  expect(within(alert).getByText("Ask Ana Diaz to give them access to Payroll.")).toBeTruthy();
  expect(within(alert).queryByRole("button", { name: /Give them access/ })).toBeNull();
});

test("an item the reader can't open is never named: the only way out is this page's access", async () => {
  const api = fakeApi();
  api.set.mockResolvedValueOnce({ refused: { ...refusal, items: [], restricted: 1 } });
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  const alert = await screen.findByRole("alertdialog", { name: "Some people who can view this page can’t open everything it uses" });
  expect(within(alert).getByText(/can’t open a restricted item it uses\. .* Nothing was saved\./)).toBeTruthy();
  expect(
    within(alert)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Cancel", "Change who can view this page"]);
});

test("Give them access opens the other item with the people it lacks, and one save writes both", async () => {
  const api = fakeApi();
  api.get.mockImplementation(async (item) =>
    item.kind === "table" ? { ...base, version: "t-v1", name: "Payroll", grants: [{ subject: { teamId: "fin" }, level: "edit" }] } : base,
  );
  api.set.mockResolvedValueOnce({ refused: refusal });
  const { onSaved } = open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  await userEvent.click(await screen.findByRole("button", { name: "Give them access to Payroll" }));
  expect(await screen.findByRole("heading", { name: "Who has access to Payroll" })).toBeTruthy();
  expect(await screen.findByRole("combobox", { name: "Access for Cleo Ng" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Save access and the page" }));
  await waitFor(() => expect(api.set).toHaveBeenCalledTimes(2));
  const sent = api.set.mock.calls[1]![0];
  // Both checked together, and each sent with the version that check gave.
  expect(api.preview).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "page", with: expect.objectContaining({ kind: "table", id: "t1" }) }));
  const both = await api.preview.mock.results.at(-1)!.value;
  expect(sent).toMatchObject({
    kind: "page",
    id: "p1",
    access: "workspace",
    version: both.items[0].version,
    with: { kind: "table", id: "t1", version: both.items[1].version },
  });
  expect(sent.with!.grants).toContainEqual({ subject: { userId: "ben" }, level: "view" });
  expect(onSaved).toHaveBeenCalledWith("Access to Month-end report saved.");
});

const toPayroll = (api: ReturnType<typeof fakeApi>) =>
  api.get.mockImplementation(async (item) =>
    item.kind === "table" ? { ...base, version: "t-v1", name: "Payroll", grants: [{ subject: { teamId: "fin" }, level: "edit" }] } : base,
  );
const giveAccess = async () => {
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  await userEvent.click(await screen.findByRole("button", { name: "Give them access to Payroll" }));
  await screen.findByRole("combobox", { name: "Access for Cleo Ng" });
};

test("the other item of a save of both offers no Make it mine: that save changes its access, never its owner", async () => {
  const api = fakeApi();
  api.get.mockImplementation(async (item) =>
    item.kind === "table"
      ? { ...base, version: "t-v1", name: "Payroll", owner: { userId: "zoe", name: "Zoe Park" }, grants: [{ subject: { teamId: "fin" }, level: "edit" }] }
      : base,
  );
  api.set.mockResolvedValueOnce({ refused: refusal });
  open(api);
  await giveAccess();
  expect(screen.getByText("Zoe Park")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Make it mine" })).toBeNull();
});

test("a save of both waits while the first item's change is refused, though the other item's passes", async () => {
  const api = fakeApi();
  toPayroll(api);
  api.set.mockResolvedValueOnce({ refused: refusal });
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  // Checked together from now on, the page's change still refused.
  api.preview.mockImplementation(answer({ refused: refusal }));
  await userEvent.click(await screen.findByRole("button", { name: "Give them access to Payroll" }));
  await screen.findByRole("combobox", { name: "Access for Cleo Ng" });
  await waitFor(() => expect(api.preview).toHaveBeenLastCalledWith(expect.objectContaining({ with: expect.objectContaining({ id: "t1" }) })));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save access and the page" }).getAttribute("aria-disabled")).toBe("true"));
  expect(screen.getByText("Save both waits: Month-end report still can’t be saved with this setting. Choose another one here, or cancel.")).toBeTruthy();
});

test("a save of both refused again offers no second Give: one save carries two items at most", async () => {
  const api = fakeApi();
  toPayroll(api);
  api.set.mockResolvedValueOnce({ refused: refusal }).mockResolvedValueOnce({ refused: refusal });
  open(api);
  await giveAccess();
  await userEvent.click(screen.getByRole("button", { name: "Save access and the page" }));
  const alert = await screen.findByRole("alertdialog");
  expect(within(alert).queryByRole("button", { name: /Give them access/ })).toBeNull();
});

test("either item changed before a save of both: the other item closes and this one reloads and says so", async () => {
  const api = fakeApi();
  toPayroll(api);
  api.set.mockResolvedValueOnce({ refused: refusal }).mockResolvedValueOnce({ changed: true });
  open(api);
  await giveAccess();
  await userEvent.click(screen.getByRole("button", { name: "Save access and the page" }));
  expect(await screen.findByText("Access was changed by someone else. Check it and save again.")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Who has access to Payroll" })).toBeNull();
});

test("a change the server refuses as such says why, and Save waits", async () => {
  const api = fakeApi();
  const why = "It holds the workspace's model key: someone who may manage harnesses and model keys makes it Private.";
  api.preview.mockRejectedValue(Object.assign(new Error(why), { code: "FORBIDDEN" }));
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  expect(within(await screen.findByRole("alert")).getByText(why)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save access" }).getAttribute("aria-disabled")).toBe("true");
});

test("Save waits until what the change does is known, and a check that fails offers Try again", async () => {
  const api = fakeApi();
  api.preview.mockRejectedValueOnce(new Error("offline"));
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("Couldn’t check what this change does.")).toBeTruthy();
  const save = screen.getByRole("button", { name: "Save access" });
  expect(save.getAttribute("aria-disabled")).toBe("true");
  await userEvent.click(save);
  expect(api.set).not.toHaveBeenCalled();
  await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(save.getAttribute("aria-disabled")).toBe("false"));
  await userEvent.click(save);
  await waitFor(() => expect(api.set).toHaveBeenCalledTimes(1));
});

test("the list waits for names, and a directory that fails offers Try again instead of unnamed lines", async () => {
  const api = fakeApi();
  api.directory.mockRejectedValueOnce(new Error("offline"));
  open(api);
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("Couldn’t load who has access.")).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Who has access" })).toBeNull();
  await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("combobox", { name: "Access for Ben Okafor" })).toBeTruthy();
});

test("someone in several teams shows the highest level they get through one", async () => {
  const two: Directory = { ...directory, teams: [...directory.teams, { teamId: "ops", name: "Ops", people: ["ben"] }] };
  const api = fakeApi({ ...base, grants: [...base.grants, { subject: { teamId: "ops" }, level: "manage" }] });
  api.directory.mockResolvedValue(two);
  open(api);
  expect(await screen.findByText("Can manage access through Ops")).toBeTruthy();
});

test("only the settings the server takes are offered, with the item's own setting", async () => {
  open(fakeApi({ ...base, access: "workspace", grants: [], settings: ["private", "workspace"] }));
  expect(await screen.findByRole("radio", { name: /Workspace/ })).toHaveProperty("checked", true);
  expect(screen.getByRole("radio", { name: /Private/ })).toBeTruthy();
  expect(screen.queryByRole("radio", { name: /Custom/ })).toBeNull();
});

test("a kind whose access can't be changed yet is shown read-only, even to someone who manages it", async () => {
  open(fakeApi({ ...base, settings: [] }));
  expect(await screen.findByRole("radio", { name: /Custom/ })).toHaveProperty("checked", true);
  expect(screen.getByRole("group").matches(":disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Save access" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  cleanup();
  render(<AccessLine state={{ ...base, settings: [] }} onChange={() => {}} />);
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
});

test("an item whose owner left says it has no owner, and someone who manages it may make it theirs", async () => {
  const api = fakeApi({ ...base, owner: null, you: "ben" });
  open(api);
  expect(await screen.findByText("Page · No owner")).toBeTruthy();
  const rows = within(await list()).getAllByRole("listitem");
  expect(within(rows[0]!).getByText("No owner")).toBeTruthy();
  await userEvent.click(within(rows[0]!).getByRole("button", { name: "Make it mine" }));
  expect(await screen.findByText("Month-end report will be yours.")).toBeTruthy();
});

test("an owner kept from the reader, as who registered a runner, is never read as no owner", async () => {
  open(fakeApi({ ...base, owner: null, ownerHidden: true, you: "ben" }));
  expect(await screen.findByText("Page")).toBeTruthy();
  expect(screen.queryByText(/No owner/)).toBeNull();
});

test("an item the reader can't open, or that is gone, says so with nothing to try again", async () => {
  const api = fakeApi();
  api.get.mockRejectedValue(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
  open(api);
  expect(await screen.findByText("You can’t open this item, or it no longer exists.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

test("a save the server no longer lets the reader see reads the item again and says it can't be opened", async () => {
  const api = fakeApi();
  api.set.mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  api.get.mockRejectedValue(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(await screen.findByText("You can’t open this item, or it no longer exists.")).toBeTruthy();
});

test("changed meanwhile: the list reloads as it is now, marked, and nothing is saved over it", async () => {
  const api = fakeApi();
  api.set.mockResolvedValueOnce({ changed: true });
  api.get.mockResolvedValueOnce(base).mockResolvedValue({ ...base, version: "v2", grants: [...base.grants, { subject: { userId: "cleo" }, level: "edit" }] });
  open(api);
  await userEvent.click(await screen.findByRole("button", { name: "Remove Ben Okafor" }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(await screen.findByText("Access was changed by someone else. Check it and save again.")).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Access for Ben Okafor" })).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Access for Cleo Ng" })).toBeTruthy();
  expect(api.set).toHaveBeenCalledTimes(1);
});

test("a failed save keeps the choices and offers Try again once", async () => {
  const api = fakeApi();
  api.set.mockRejectedValueOnce(new Error("offline"));
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("Couldn’t save access.")).toBeTruthy();
  expect(screen.getByRole("radio", { name: /Workspace/ })).toHaveProperty("checked", true);
  await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(api.set).toHaveBeenCalledTimes(2));
});

test("loading, then a load that fails offers Try again", async () => {
  const api = fakeApi();
  api.get.mockRejectedValueOnce(new Error("offline"));
  open(api);
  expect(screen.getByText("Loading who has access…")).toBeTruthy();
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("Couldn’t load who has access.")).toBeTruthy();
  await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("heading", { name: "Who has access to Month-end report" })).toBeTruthy();
});

test("a conversation's readers can read it, with no level to choose", async () => {
  open(fakeApi({ ...base, name: "Payroll questions", gives: "view", grants: [{ subject: { userId: "ben" }, level: "view" }] }), {
    kind: "conversation",
    id: "c1",
  });
  const rows = within(await list()).getAllByRole("listitem");
  expect(await within(rows[1]!).findByText("Can read")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Access for Ben Okafor" })).toBeNull();
});

test("the header line names the access and the owner, with Change only for those who manage it", async () => {
  const onChange = vi.fn();
  render(<AccessLine state={{ ...base, grants: [] }} onChange={onChange} />);
  expect(screen.getByText("Who has access: Custom (only you)")).toBeTruthy();
  expect(screen.getByText("Owner: Ana Diaz")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  expect(onChange).toHaveBeenCalled();
  cleanup();
  render(<AccessLine state={{ ...base, grants: [], you: "ben", manage: false }} onChange={onChange} />);
  expect(screen.getByText("Who has access: Custom (only Ana Diaz)")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
});

function header(api: AccessApi) {
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ItemAccess item={page} calls={api} />
    </QueryClientProvider>,
  );
}

test("an item's header shows its access line, Change opens the dialog, and a save is said and read again", async () => {
  const api = fakeApi({ ...base, access: "workspace", grants: [] });
  header(api);
  await userEvent.click(await screen.findByRole("button", { name: "Change" }));
  await userEvent.click(await screen.findByRole("radio", { name: /Private/ }));
  await userEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(await screen.findByRole("status")).toHaveProperty("textContent", expect.stringMatching(/saved/i));
  await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(2));
});

test("an item whose access the person can't read shows no access line", async () => {
  const api = fakeApi();
  api.get.mockRejectedValue(Object.assign(new Error("not found"), { code: "NOT_FOUND" }));
  header(api);
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  expect(screen.queryByText(/Private|Workspace|Custom/)).toBeNull();
});

/** A check that answers only when told: `settle` answers the oldest one asked. */
function held(api: ReturnType<typeof fakeApi>) {
  const waiting: (() => void)[] = [];
  api.preview.mockImplementation((change) => new Promise((resolve) => waiting.push(() => void answer()(change).then(resolve))));
  return { settle: async () => waitFor(() => expect(waiting.length).toBeGreaterThan(0)).then(() => waiting.shift()!()) };
}
const saveButton = () => screen.getByRole("button", { name: "Save access" });
const offered = () => saveButton().getAttribute("aria-disabled") === "false";

// Save is offered on a complete check alone, and sends exactly the versions it gave; whatever else, nothing is sent.
test.each([
  {
    state: "loading",
    run: async () => {
      const api = fakeApi();
      held(api);
      open(api);
      await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
      return { api, expected: null, sent: 0 };
    },
  },
  {
    state: "failed",
    run: async () => {
      const api = fakeApi();
      api.preview.mockRejectedValue(new Error("offline"));
      open(api);
      await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
      expect(await screen.findByText("Couldn’t check what this change does.")).toBeTruthy();
      return { api, expected: null, sent: 0 };
    },
  },
  {
    state: "refreshing",
    run: async () => {
      const api = fakeApi();
      const check = held(api);
      const { client } = open(api);
      await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
      await check.settle();
      await waitFor(() => expect(offered()).toBe(true));
      // Read again (a save elsewhere, a refusal said back): what was read before no longer counts.
      void client.invalidateQueries({ queryKey: ["access", "check"] });
      await waitFor(() => expect(offered()).toBe(false));
      return { api, expected: null, sent: 0 };
    },
  },
  {
    state: "changed since",
    run: async () => {
      const api = fakeApi();
      api.set.mockResolvedValueOnce({ changed: true });
      open(api);
      await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
      await waitFor(() => expect(offered()).toBe(true));
      await userEvent.click(saveButton());
      expect(await screen.findByText("Access was changed by someone else. Check it and save again.")).toBeTruthy();
      // The state and its check read again as a whole: the same change, checked anew.
      await userEvent.click(screen.getByRole("radio", { name: /Workspace/ }));
      await waitFor(() => expect(offered()).toBe(true));
      return { api, expected: `p1-check${checks}`, sent: 2 };
    },
  },
  {
    state: "complete",
    run: async () => {
      const api = fakeApi();
      open(api);
      await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
      await waitFor(() => expect(offered()).toBe(true));
      return { api, expected: `p1-check${checks}`, sent: 1 };
    },
  },
])("a check $state: Save is offered only on a complete one, with its versions", async ({ run }) => {
  const { api, expected, sent = 0 } = await run();
  await userEvent.click(saveButton());
  await waitFor(() => expect(api.set).toHaveBeenCalledTimes(sent));
  if (expected) expect(api.set.mock.calls.at(-1)![0]).toMatchObject({ access: "workspace", version: expected });
  else expect(offered()).toBe(false);
});

test("a save the server refuses for a rule of its kind reads the dialog's state and its check again before anything is saved", async () => {
  const api = fakeApi();
  api.set.mockRejectedValueOnce(Object.assign(new Error("More arrived."), { code: "CONFLICT" }));
  open(api);
  await userEvent.click(await screen.findByRole("radio", { name: /Workspace/ }));
  await waitFor(() => expect(offered()).toBe(true));
  const [gets, asked] = [api.get.mock.calls.length, api.preview.mock.calls.length];
  await userEvent.click(saveButton());
  expect(await screen.findByText("More arrived.")).toBeTruthy();
  await waitFor(() => expect([api.get.mock.calls.length > gets, api.preview.mock.calls.length > asked]).toEqual([true, true]));
  await waitFor(() => expect(offered()).toBe(true));
  await userEvent.click(saveButton());
  await waitFor(() => expect(api.set.mock.calls.at(-1)![0]).toMatchObject({ version: `p1-check${checks}` }));
});

test("the built-in teams are offered by their names, Managers and Members following roles, with no count of their people", async () => {
  const api = fakeApi({ ...base, grants: [] });
  api.directory.mockResolvedValue({
    ...directory,
    builtins: [
      { teamId: "t_managers", builtin: "managers" },
      { teamId: "t_members", builtin: "members" },
    ],
  });
  const user = userEvent.setup();
  open(api);
  const add = await screen.findByRole("combobox", { name: "Add a person or a team" });
  await user.type(add, "Manag");
  await user.click(await screen.findByRole("option", { name: "Managers" }));
  expect(within(await list()).getByText("Managers")).toBeTruthy();
});
