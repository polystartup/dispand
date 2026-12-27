// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import {
  besideTemplates,
  needsReview,
  templateRows,
  UpdatePlan,
  withTemplates,
  type UpdateAddition,
  type UpdateChange,
  type UpdateConflict,
} from "./PluginUpdate.tsx";
import { say } from "@dispand/domain/messages/index.ts";
import { createI18n } from "../../lib/i18n.ts";

afterEach(cleanup);

const at = (kind: UpdateChange["kind"], name: string, field: string) => ({ key: `${kind}:${name}:${field}`, kind, id: name, name, field });
const conflicts: UpdateConflict[] = [{ ...at("agent", "Drafting", "systemPrompt"), old: "Draft.", mine: "Mine.", next: "Draft well." }];
const changes: UpdateChange[] = [
  { ...at("agent", "Matter upkeep", "toolIds"), class: "widening", before: [], after: ["tool_1"] },
  { ...at("tool", "case-law", "url"), class: "widening", before: "https://a.example/mcp", after: "https://b.example/mcp" },
  { ...at("agent", "Intake", "systemPrompt"), class: "wording", before: "Read.", after: "Read each email." },
  { ...at("skill", "law-firm", "file:legal-research/SKILL.md"), class: "wording", before: "Old.", after: "New." },
  { ...at("agent", "Drafting", "dataTables"), class: "silent", before: ["tbl_1"], after: [] },
];
const names = { tool_1: "case-law", tbl_1: "Research" };

test("an update needs the owner's eyes for a conflict, a widening change or a change of wording, and for nothing else", () => {
  expect(needsReview({ conflicts: [], changes: [changes[4]!] })).toBe(false);
  expect(needsReview({ conflicts: [], changes: [] })).toBe(false);
  expect(needsReview({ conflicts, changes: [] })).toBe(true);
  expect(needsReview({ conflicts: [], changes: [changes[2]!] })).toBe(true);
  expect(needsReview({ conflicts: [], changes: [changes[0]!] })).toBe(true);
});

test("a conflict shows the three values and keeps the owner's unless they take the plugin's", async () => {
  const take = vi.fn();
  render(<UpdatePlan conflicts={conflicts} changes={[]} names={names} take={[]} busy={false} onTake={take} />);
  const conflict = screen.getByRole("group", { name: "Drafting: Instructions" });
  for (const text of ["Draft.", "Mine.", "Draft well."]) expect(conflict.textContent).toContain(text);
  expect(within(conflict).getByRole<HTMLInputElement>("radio", { name: "Keep mine" }).checked).toBe(true);
  await userEvent.click(within(conflict).getByRole("radio", { name: "Take the plugin's" }));
  expect(take).toHaveBeenCalledWith("agent:Drafting:systemPrompt", true);
});

test("what an agent gains and where a tool's calls go are listed by name; wording is one line that opens; the rest is a count", async () => {
  render(<UpdatePlan conflicts={[]} changes={changes} names={names} take={[]} busy={false} onTake={() => {}} />);
  const widening = screen.getByRole("list", { name: "Changes that give more" });
  expect(
    within(widening)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual([
    "Matter upkeep · Tools: none → case-law",
    "case-law · URL: https://a.example/mcp → https://b.example/mcpClears its sign-in, and its saved headers when the origin or the transport changes: enter them again on the tool's page.",
  ]);
  const wording = screen.getByText("2 wording changes");
  // Closed: the texts are there to read, not in the way.
  expect((wording.closest("details") as HTMLDetailsElement).open).toBe(false);
  await userEvent.click(wording);
  expect(wording.closest("details")!.textContent).toContain("Read each email.");
  expect(wording.closest("details")!.textContent).toContain("legal-research/SKILL.md");
  expect(screen.getByText("1 other change follows the plugin.")).toBeTruthy();
});

const additions: UpdateAddition[] = [
  { key: "primitive:Invoices", kind: "primitive", name: "Invoices", detail: say("plugins.update.tableCount", { count: 1 }) },
  { key: "agent:Billing", kind: "agent", name: "Billing", detail: { text: "Prepares invoices." } },
];

test("what a version adds is named, with where it gets made: the update has no box to tick for it", () => {
  expect(needsReview({ conflicts: [], changes: [], additions })).toBe(true);
  render(<UpdatePlan conflicts={[]} changes={[]} names={{}} take={[]} busy={false} onTake={() => {}} additions={additions} />);
  const added = screen.getByRole("list", { name: "New in this version" });
  expect(
    within(added)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["Invoices · TableA table with 1 field.", "Billing · AgentPrepares invoices."]);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText(/Set up opens afterwards/)).toBeTruthy();
});

test("what only arrives at a later update is said, one sentence each", () => {
  render(
    <UpdatePlan
      conflicts={[]}
      changes={[]}
      names={{}}
      take={[]}
      busy={false}
      onTake={() => {}}
      later={[
        say("plugins.update.laterCatalog", { element: "Drafting", tool: "GitHub" }),
        say("plugins.update.laterAdded", { element: "Drafting", name: "Billing" }),
      ]}
    />,
  );
  const list = screen.getByRole("list", { name: "Arrives later" });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual([
    "Drafting names the catalog tool “GitHub”, which you haven't added: once you add it in Plugins › Tools, give it to Drafting on its page.",
    "Drafting names “Billing”, which this version adds: once you set “Billing” up, Set up offers to give it to Drafting.",
  ]);
});

test("release notes are the plugin's own words for its new version, as plain text, or the two commits when it has none", async () => {
  const { ReleaseNotes } = await import("./PluginUpdate.tsx");
  const { rerender } = render(
    <ReleaseNotes notes={{ from: "a".repeat(40), to: "b".repeat(40), version: "1.1.0", text: "## 1.1.0\n\n- <b>Shorter</b> replies." }} />,
  );
  const notes = screen.getByText("Release notes for 1.1.0");
  await userEvent.click(notes);
  const body = notes.closest("details")!;
  // Shown as written: no markup reaches the page.
  expect(body.textContent).toContain("<b>Shorter</b> replies.");
  expect(body.querySelector("b")).toBeNull();
  rerender(<ReleaseNotes notes={{ from: "a".repeat(40), to: "b".repeat(40), version: null, text: null }} />);
  expect(screen.getByText("No release notes: from aaaaaaa to bbbbbbb.")).toBeTruthy();
});

test("a table's changes are boxes with their starting ticks; one that can't apply says why and can't be ticked", async () => {
  const { TableChanges, startingTicks } = await import("./PluginUpdate.tsx");
  const tick = vi.fn();
  const tables = [
    {
      tableId: "tbl_1",
      name: "Matters",
      changes: [
        { key: "add:Fee", kind: "add" as const, field: "Fee", ticked: true },
        { key: "remove:Conclusions", kind: "remove" as const, field: "Conclusions", ticked: false, loses: 42, stops: ["Close matter"] },
        { key: "retype:Stage", kind: "retype" as const, field: "Stage", ticked: false, stale: say("plugins.table.ownerField") },
        { key: "add:Invoice", kind: "add" as const, field: "Invoice", ticked: false, waiting: "Invoices" },
      ],
    },
  ];
  expect(needsReview({ conflicts: [], changes: [], tables })).toBe(true);
  // A name a definition gives that only arrives later is news on its own: the screen says it.
  expect(needsReview({ conflicts: [], changes: [], later: [say("plugins.update.laterCatalog", { element: "Drafting", tool: "GitHub" })] })).toBe(true);
  render(<TableChanges tables={tables} ticked={{ tbl_1: ["add:Fee"] }} busy={false} onTick={tick} />);
  const table = screen.getByRole("group", { name: "Matters" });
  expect(within(table).getByRole<HTMLInputElement>("checkbox", { name: /Add the field Fee/ }).checked).toBe(true);
  expect(within(table).getByText(/it stops the workflow Close matter/)).toBeTruthy();
  const removal = within(table).getByRole<HTMLInputElement>("checkbox", { name: /Remove the field Conclusions/ });
  expect(removal.checked).toBe(false);
  expect(removal.closest("label")!.textContent).toContain("removes the values of 42 rows");
  expect(within(table).getByRole<HTMLInputElement>("checkbox", { name: /Change the type of Stage/ }).disabled).toBe(true);
  expect(table.textContent).toContain("You changed this field.");
  expect(table.textContent).toContain("Waits for the table Invoices");
  expect(startingTicks(tables)).toEqual({ tbl_1: ["add:Fee"] });
  await userEvent.click(removal);
  expect(tick).toHaveBeenCalledWith("tbl_1", "remove:Conclusions");
});

test("a conflict of an agent's field, or of a skill's file, can be handed to Stem", async () => {
  const conflicts = [
    { key: "agent:a:systemPrompt", kind: "agent" as const, id: "a", name: "Drafting", field: "systemPrompt", old: "Old", mine: "Mine", next: "New" },
    { key: "skill:p:file:x.md", kind: "skill" as const, id: "p", name: "legal", field: "file:x.md", old: "a", mine: "b", next: "c" },
  ];
  const onStem = vi.fn();
  const onTake = vi.fn();
  render(<UpdatePlan conflicts={conflicts} changes={[]} names={{}} take={[]} busy={false} onTake={onTake} stem={[]} onStem={onStem} />);
  const agent = screen.getByRole("group", { name: /Drafting/ });
  await userEvent.click(within(agent).getByRole("radio", { name: "Let Stem deal with it" }));
  expect(onStem).toHaveBeenCalledWith("agent:a:systemPrompt", true);
  expect(onTake).toHaveBeenCalledWith("agent:a:systemPrompt", false);
  await userEvent.click(within(screen.getByRole("group", { name: /legal/ })).getByRole("radio", { name: "Let Stem deal with it" }));
  expect(onStem).toHaveBeenCalledWith("skill:p:file:x.md", true);
});

test("a skill's reworded file names the agents it reaches; a tool's new address says what it clears", async () => {
  const changes = [
    {
      key: "skill:p:file:x/SKILL.md",
      kind: "skill" as const,
      id: "p",
      name: "legal",
      field: "file:x/SKILL.md",
      class: "wording" as const,
      before: "a",
      after: "b",
      reaches: ["Intake", "Drafting"],
    },
    {
      key: "tool:t:url",
      kind: "tool" as const,
      id: "t",
      name: "Case law",
      field: "url",
      class: "widening" as const,
      before: "https://a.example/mcp",
      after: "https://b.example/mcp",
    },
  ];
  render(<UpdatePlan conflicts={[]} changes={changes} names={{}} take={[]} busy={false} onTake={vi.fn()} />);
  expect(screen.getByText(/Clears its sign-in/)).toBeTruthy();
  await userEvent.click(screen.getByText(/1 wording change/));
  expect(screen.getByText("Reaches Intake and Drafting")).toBeTruthy();
});

test("a skill an agent gains shows what it tells it, file by file", async () => {
  const changes = [
    {
      key: "agent:d:skillPackageIds",
      kind: "agent" as const,
      id: "d",
      name: "Drafting",
      field: "skillPackageIds",
      class: "widening" as const,
      before: [],
      after: ["pkg_1"],
      gained: [{ name: "legal", files: [{ path: "legal/SKILL.md", text: "Cite the court." }] }],
    },
  ];
  render(<UpdatePlan conflicts={[]} changes={changes} names={{}} take={[]} busy={false} onTake={vi.fn()} />);
  await userEvent.click(screen.getByText(/What the skill legal tells it \(1 file\)/));
  expect(screen.getByText("Cite the court.")).toBeTruthy();
});

test("a table can be handed to Stem: its boxes are then left to it, unticked and disabled", async () => {
  const { TableChanges } = await import("./PluginUpdate.tsx");
  const tables = [{ tableId: "tbl_1", name: "Matters", changes: [{ key: "add:Fee", kind: "add" as const, field: "Fee", ticked: true }] }];
  const onStem = vi.fn();
  const { rerender } = render(<TableChanges tables={tables} ticked={{ tbl_1: ["add:Fee"] }} busy={false} onTick={() => {}} stem={[]} onStem={onStem} />);
  await userEvent.click(screen.getByRole("checkbox", { name: "Let Stem deal with it" }));
  expect(onStem).toHaveBeenCalledWith("tbl_1", true);
  rerender(<TableChanges tables={tables} ticked={{ tbl_1: ["add:Fee"] }} busy={false} onTick={() => {}} stem={["table:tbl_1"]} onStem={onStem} />);
  const fee = screen.getByRole<HTMLInputElement>("checkbox", { name: /Add the field Fee/ });
  expect([fee.checked, fee.disabled]).toEqual([false, true]);
  expect(screen.getByText(/Stem picks which of these changes apply after the update/)).toBeTruthy();
});

test("a skill the plugin drops where the owner has files is one question, about the whole skill, which Stem can't take", async () => {
  const take = vi.fn();
  const dropped: UpdateConflict = { ...at("skill", "law-firm", "folder:research"), old: ["research/SKILL.md"], mine: ["research/notes.md"], next: null };
  render(<UpdatePlan conflicts={[dropped]} changes={[]} names={{}} take={[]} busy={false} onTake={take} onStem={() => {}} />);
  const conflict = screen.getByRole("group", { name: "law-firm: the skill research" });
  expect(conflict.textContent).toContain("This version no longer has this skill, and you added or changed files in it.");
  expect(conflict.textContent).toContain("research/notes.md");
  expect(within(conflict).getAllByRole("radio")).toHaveLength(2);
  await userEvent.click(within(conflict).getByRole("radio", { name: "Take the plugin's" }));
  expect(take).toHaveBeenCalledWith(dropped.key, true);
});

test("a changed file of a skill the owner removed says the skill stays removed, and names no agent", async () => {
  const file = { ...at("skill", "legal", "file:x/SKILL.md"), class: "wording" as const, before: "a", after: "b", reaches: [], removed: true };
  render(<UpdatePlan conflicts={[]} changes={[file]} names={{}} take={[]} busy={false} onTake={vi.fn()} />);
  await userEvent.click(screen.getByText(/1 wording change/));
  expect(screen.getByText("You removed this skill, and it stays removed. Resetting this file would bring in its new text.")).toBeTruthy();
  expect(screen.queryByText("No agent uses this skill yet")).toBeNull();
});

test("a template's change reads once: its agents' own rows of the same field are left out, their other changes kept", () => {
  const change = (name: string, field: string) => ({ ...at("agent", name, field), class: "wording" as const, before: "a", after: "b" });
  const template = { template: "Intake", field: "systemPrompt", class: "wording" as const, before: "a", after: "b" };
  const reaches = [
    { id: "a1", template: "intake" },
    { id: "a2", template: null },
  ];
  const kept = besideTemplates([change("a1", "systemPrompt"), change("a1", "name"), change("a2", "systemPrompt")], [template], reaches);
  expect(kept.map((c) => c.key)).toEqual(["agent:a1:name", "agent:a2:systemPrompt"]);
});

test("a template's change reads under its name, with the agents it reaches when there are some; all tables are said as all", () => {
  const t = createI18n("en").getFixedT("en", "plugins");
  const change = { template: "Intake", field: "tables", class: "widening" as const, before: ["Clients"], after: null };
  const [none] = templateRows(t, [change]);
  expect(none).toMatchObject({ name: "Template “Intake”, for agents made from it next", field: "dataTables", before: ["Clients"] });
  expect(none!.after).not.toBeNull();
  const [some] = templateRows(
    t,
    [change],
    [
      { template: "intake", name: "Intake, Paris" },
      { template: "Intake", name: "Intake, Lyon" },
      { template: null, name: "Mine" },
    ],
  );
  expect(some!.name).toBe("Template “Intake”: reaches Intake, Paris, Intake, Lyon, and the agents made from it next");
});

test("a skill a template newly gives its agents keeps its files on the template's row, read before the update", () => {
  const t = createI18n("en").getFixedT("en", "plugins");
  const files = [{ path: "legal/SKILL.md", text: "Cite the case." }];
  const own = (id: string) => ({
    ...at("agent", id, "skillPackageIds"),
    class: "widening" as const,
    before: [],
    after: ["pkg"],
    gained: [{ name: "legal", files }],
  });
  const template = { template: "Intake", field: "skills", class: "widening" as const, before: [], after: ["legal"] };
  const reaches = [
    { id: "a1", template: "intake", name: "Intake, Paris" },
    { id: "a2", template: "Intake", name: "Intake, Lyon" },
  ];
  const rows = withTemplates(t, { changes: [own("a1"), own("a2")], templates: [template], reaches }, (items) => items.join(", "));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ key: "template:Intake:skills", gained: [{ name: "legal", files }] });
});
