import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const src = join(import.meta.dirname, "..");
const root = join(src, "../../..");
const screens = (dir: string, keep: (name: string) => boolean = () => true) =>
  readdirSync(join(src, dir))
    .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx") && keep(name))
    .map((name) => `${dir}/${name}`);

/** Files of the decision screens that show nothing of their own: what they get was made visible by the screen that renders them. */
const FED = new Map([
  ["components/questions/ProposalPermissions.tsx", "ProposalSummary passes it the proposal it made visible"],
  ["components/questions/ProposalTables.tsx", "ProposalSummary passes it the proposal it made visible"],
  ["components/questions/WorkflowEffects.tsx", "ProposalSummary passes it the proposal it made visible"],
  ["components/questions/ProposalScan.tsx", "shows no plugin text: the scan card and the install sheet it opens write theirs out"],
  ["components/questions/MoveItem.tsx", "picks a person to pass an item to: it shows people's names, never what the item asks"],
  ["components/questions/RecordedProposalScope.tsx", "shows counts only: ProposalItems makes the proposal visible"],
  ["components/settings/PluginRowScan.tsx", "a list row's scan lines: their only plugin text is the report, which the scan card writes out"],
  ["components/settings/PluginRow.tsx", "a list row: deciding happens in the sheet it opens"],
  ["components/settings/SkillEditor.tsx", "an editor: the person's own text, shown as it will be saved"],
  ["components/settings/SkillAccess.tsx", "shows no skill text: the shared Who has access dialog it mounts names the items"],
]);

// Every screen where a person approves, answers or accepts something shows invisible characters written out: a new one must too.
test("every decision screen and every quoting path writes invisible characters out", () => {
  const files = [
    ...screens("components/questions"),
    ...screens("components/memory"),
    ...screens("components/settings", (name) => /^(Plugin|Skill)/.test(name)),
  ];
  expect(files.length).toBeGreaterThan(25);
  // The helper itself, or `shownProposal` (ProposalItems), which uses it.
  const uses = (text: string) => text.includes("@dispand/domain/visible-text") || text.includes("shownProposal(");
  const missing = files.filter((file) => !FED.has(file) && !uses(readFileSync(join(src, file), "utf8")));
  expect(missing).toEqual([]);
  // The messages every screen renders, push notifications and the connected apps' views.
  for (const [file, needs] of [
    ["apps/web/src/lib/message.ts", "visibleText("],
    ["packages/domain/src/push/sender.ts", "visibleText("],
    ["packages/domain/src/connector/view.ts", "visibleTextScript"],
    ["packages/domain/src/connector/view/shell.js", "visibleText("],
  ] as const)
    expect(readFileSync(join(root, file), "utf8"), file).toContain(needs);
});
