// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import type { ProposalView } from "./ProposalItems.tsx";
import { ProposalSummary } from "./ProposalSummary.tsx";
import { shownFields, tablePreviews } from "./ProposalTables.tsx";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({ workspaces: [], current: { organizationId: "o", workspaceId: "w", name: "W", role: "owner", permissions: permissionsAt("owner") } }),
}));
vi.mock("./PluginInstallItem.tsx", () => ({ PluginInstallItem: () => null }));

afterEach(cleanup);

const item = (tool: string, input: unknown, refs: string[] = []) => ({ tool, input, refs, used: false });
const addField = (tableId: unknown, name: string, more: object = {}) =>
  item("fields_create", { tableId, name, type: "text", ...more }, ["tableId", "referencesTableId"]);
const field = (id: string, name: string, more: object = {}) => ({ id, name, type: "text" as const, choices: [], referencesTableId: null, ...more });
const fieldName = (name: string) => ({ kind: "field", name });

/** People (existing, eight fields) changed from two groups, and Work (new). */
const proposal: ProposalView = {
  id: "prop_1",
  status: "asked",
  outcome: "Track work",
  groups: [
    { name: "People are known", items: [0, 1, 2] },
    { name: "Work is tracked", items: [3, 4, 5, 6] },
  ],
  consequences: [{ item: 6, kind: "loss" }],
  items: [
    addField("tbl_p", "Phone"),
    item("fields_update", { id: "fld_7", name: "State", choices: [{ label: "Open" }, { label: "Closed" }] }, ["id"]),
    item("fields_update", { id: { $item: 0 }, name: "Mobile" }, ["id"]),
    { ...item("tables_create", { name: "Work" }), creates: "table" },
    addField({ $item: 3 }, "Person", { type: "reference", referencesTableId: "tbl_p" }),
    addField({ $item: 3 }, "Stage", { type: "single-select", choices: [{ label: "Queued" }, { label: "Done" }] }),
    item("fields_delete", { id: "fld_8" }, ["id"]),
  ],
  names: { tbl_p: { kind: "table", name: "People" }, fld_7: fieldName("Status"), fld_8: fieldName("Old notes") },
  tables: {
    tbl_p: [
      ...["Name", "Email", "City", "Role", "Source", "Owner"].map((name, i) => field(`fld_${i + 1}`, name)),
      field("fld_7", "Status", { type: "single-select", choices: [{ id: "c", label: "Open" }] }),
      field("fld_8", "Old notes", { type: "long-text" }),
    ],
  },
};

test("a table is drawn once with all its changes, in the group of its first one", () => {
  render(<ProposalSummary proposal={proposal} />);
  fireEvent.click(screen.getByRole("button", { name: /People are known.*1 changed table/ }));
  fireEvent.click(screen.getByRole("button", { name: /Work is tracked.*1 new table/ }));
  expect(screen.getAllByRole("region", { name: "People" })).toHaveLength(1);
  const people = screen.getByRole("region", { name: "People" });
  expect(people.textContent).toContain("Existing table · 9 fields · 3 fields change");
  // Added then renamed by the proposal: one new field, under its last name, with no before.
  const columns = within(people)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(columns).toEqual([
    "Name" + "Text",
    "StateRenamed · New choicesSingle select · 2 choiceswas “Status”",
    "Old notesDeletedLong text",
    "MobileNewText",
    "+5 moreUnchanged",
  ]);
  // A loss says so without a click.
  expect(within(people).getByText(/^Delete the field/).textContent).toContain("Old notes");
  expect(within(people).getByText("This can't be undone.")).toBeTruthy();
  fireEvent.click(within(people).getByRole("button", { name: /5 more/ }));
  expect(within(people).getAllByRole("listitem")).toHaveLength(10);
  fireEvent.click(within(people).getByRole("button", { name: /^State/ }));
  expect(people.textContent).toContain("Was: Open");
  expect(people.textContent).toContain("Becomes: Open and Closed");
  // A new table marks nothing as new, and says what its references name.
  const work = screen.getByRole("region", { name: "Work" });
  expect(
    within(work)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["NameText", "PersonRows of People", "StageSingle select · 2 choices"]);
});

test("only unchanged fields of an existing table are folded away, however many change", () => {
  const plain = Array.from({ length: 12 }, (_, i) => ({ key: `${i}`, name: `F${i}`, type: "text" as const, choices: [], was: {} }));
  expect(shownFields({ fields: plain, isNew: true }).map((f) => f.name)).toEqual(["F0", "F1", "F2", "F3"]);
  const changed = plain.map((f, i) => (i > 4 ? { ...f, was: { name: "Old" } } : f));
  expect(shownFields({ fields: changed, isNew: false }).map((f) => f.name)).toEqual(["F0", ...plain.slice(5).map((f) => f.name)]);
  // One field alone is not worth folding.
  expect(shownFields({ fields: plain.slice(0, 5), isNew: false })).toHaveLength(5);
});

test("a change that can't be placed, or names something not the person's, stays a plain change", () => {
  const foreign: ProposalView = {
    ...proposal,
    groups: null,
    consequences: [],
    items: [
      addField("tbl_other", "Phone"),
      item("fields_delete", { id: "fld_gone" }, ["id"]),
      { ...item("tables_create", { name: "Work" }), creates: "table" },
    ],
    names: { fld_gone: fieldName("Gone") },
    tables: {},
  };
  expect(tablePreviews(foreign).flatMap((p) => p.items)).toEqual([2]);
  render(<ProposalSummary proposal={foreign} />);
  // Its group opens by itself, on the table it can't name.
  expect(screen.getByText(/^Add the field Phone/).textContent).toContain("Deleted table");
  expect(screen.getByText(/^Delete the field/).textContent).toContain("Gone");
});

test("a new order, a new type and a renamed table show on the table", () => {
  const [preview] = tablePreviews({
    ...proposal,
    names: { ...proposal.names, ...Object.fromEntries(["Name", "Email", "City"].map((name, i) => [`fld_${i + 1}`, fieldName(name)])) },
    items: [
      item("tables_rename", { id: "tbl_p", name: "Contacts" }, ["id"]),
      item("fields_retype", { id: "fld_2", type: "url", dryRun: false }, ["id"]),
      item("fields_reorder", { tableId: "tbl_p", fieldIds: ["fld_1", "fld_3", "fld_2"] }, ["tableId"]),
    ],
  });
  expect(preview).toMatchObject({ renamed: "Contacts", reordered: true, items: [0, 1, 2] });
  expect(preview!.fields.slice(0, 3)).toMatchObject([{ name: "Name" }, { name: "City" }, { name: "Email", type: "url", was: { type: "text" } }]);
});

test("a schedule turned off says so", () => {
  const config = { kind: "schedule", cron: "0 9 * * 1", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const off = { ...item("triggers_update", { id: "trg_1", enabled: false }, ["id"]), before: { enabled: true, config } };
  render(
    <ProposalSummary proposal={{ ...proposal, groups: null, items: [off, off], consequences: [], names: { trg_1: { kind: "trigger", name: "Digest" } } }} />,
  );
  expect(screen.getAllByRole("button", { name: /Every Monday at 09:00.*Digest.*Changed · Off/ })).toHaveLength(2);
  // Nothing is left for a group.
  expect(document.querySelector("[data-groups]")).toBeNull();
});

test("a retype drops the reference and the choices the new type can't hold", () => {
  const [preview] = tablePreviews({
    ...proposal,
    names: { ...proposal.names, fld_2: fieldName("Firm"), fld_3: fieldName("Stage") },
    tables: {
      tbl_p: [
        field("fld_1", "Name"),
        field("fld_2", "Firm", { type: "reference", referencesTableId: "tbl_f" }),
        field("fld_3", "Stage", { type: "single-select", choices: [{ id: "c1", label: "Idea" }] }),
      ],
    },
    items: [
      item("fields_retype", { id: "fld_2", type: "text", dryRun: false }, ["id"]),
      item("fields_retype", { id: "fld_3", type: "text", dryRun: false }, ["id"]),
    ],
  });
  expect(preview!.fields.slice(1)).toMatchObject([
    { name: "Firm", type: "text", references: undefined, was: { type: "reference" } },
    { name: "Stage", type: "text", choices: [], was: { type: "single-select" } },
  ]);
});

test.each([
  { lng: "en" as const, one: "1 file will be deleted for good.", many: "3 files will be deleted for good." },
  { lng: "fr" as const, one: "1 fichier sera supprimé définitivement.", many: "3 fichiers seront supprimés définitivement." },
])("a type change says how many files it deletes, wherever the card tells it ($lng)", ({ lng, one, many }) => {
  const retype = (files?: number) => ({
    ...item("fields_retype", { id: "fld_1", type: "text", dryRun: false }, ["id"]),
    ...(files ? { shown: { files } } : {}),
  });
  const show = (items: ProposalView["items"]) => {
    cleanup();
    const view: ProposalView = {
      ...proposal,
      groups: null,
      items,
      consequences: items.map((_, i) => ({ item: i, kind: "loss" as const })),
      names: { ...proposal.names, fld_1: fieldName("Contract") },
      tables: { tbl_p: [field("fld_1", "Contract", { type: "attachment" })] },
    };
    render(
      <I18nextProvider i18n={createI18n(lng)}>
        <ProposalSummary proposal={view} />
      </I18nextProvider>,
    );
    for (const group of screen.queryAllByRole("button", { expanded: false })) fireEvent.click(group);
  };
  // Alone, it shows whole, once.
  show([retype(1)]);
  expect(screen.getAllByText(one)).toHaveLength(1);
  // Among others, on its table and under "On approval".
  show([retype(3), addField("tbl_p", "Phone")]);
  expect(screen.getAllByText(many)).toHaveLength(2);
  show([retype()]);
  expect(screen.queryByText(/for good|définitivement/)).toBeNull();
});
