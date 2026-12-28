// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { ProposalGrants } from "./ProposalGrants.tsx";

afterEach(cleanup);

const show = (tool: string, grants: object) =>
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <ProposalGrants item={{ tool, shown: { grants } }} />
    </I18nextProvider>,
  );

test("a copy's card names each of its grants: tables, tools, who it consults and escalates to, what it learns, and what runs unasked and when", () => {
  show("agents_duplicate", {
    bundles: ["data"],
    tables: ["Clients"],
    missingTables: ["Research"],
    tools: ["Case law"],
    consultMode: "whitelist",
    consults: ["Intake"],
    privateConsults: 1,
    escalateMode: "whitelist",
    escalations: ["Ada"],
    otherEscalations: 1,
    preferAgents: true,
    selfLearning: ["data"],
    unasked: ["Case law › lookup"],
    unaskedWhen: [
      { name: "Case law › search", runWhen: [{ argument: "court", operator: "oneOf", value: ["Paris", "Lyon"] }], neverWhen: [] },
      {
        name: "Mail › send",
        runWhen: [{ argument: "to", operator: "endsWith", value: "@firm.example" }],
        neverWhen: [{ argument: "cc", operator: "endsWith", value: "@other.example" }],
      },
      // A Run with "never when" rules: it runs unasked unless one holds.
      { name: "Mail › draft", runWhen: [], neverWhen: [{ argument: "to", operator: "oneOf", value: ["boss@firm.example"] }] },
    ],
  });
  const lines = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(lines).toEqual([
    expect.stringMatching(/^What its Jobs may do: /),
    "Tables: Clients",
    "Made without, as not set up or not open to this Job: Research",
    "Tools: Case law",
    "May consult: Intake",
    "May consult 1 private agent, not named here",
    "May escalate to: Ada",
    "May escalate to 1 more person, not named here",
    "Prefers to ask agents over humans",
    expect.stringMatching(/^Learns: /),
    "Runs without asking, as on the original: Case law › lookup",
    'Runs without asking, as on the original: Case law › search, when "court" is "Paris" or "Lyon"',
    'Runs without asking, as on the original: Mail › send, when "to" ends with "@firm.example", unless "cc" ends with "@other.example"',
    'Runs without asking, as on the original: Mail › draft, unless "to" is "boss@firm.example"',
  ]);
});

test("a value with “or” or quotes in it reads apart from two values, and hidden characters in a name or a value are shown", () => {
  show("agents_duplicate", {
    consultMode: "whitelist",
    consults: ["Intake\u202Etxt"],
    unaskedWhen: [
      {
        name: "Mail › send",
        runWhen: [{ argument: "to", operator: "endsWith", value: "@firm.example" }],
        neverWhen: [{ argument: "cc", operator: "oneOf", value: ["a or b", 'Paris" or "Lyon', "wire  transfer"] }],
      },
      { name: "Pay › send", runWhen: [], neverWhen: [{ argument: "amount", operator: "atLeast", value: 4e-21 }] },
      {
        name: "Mail › read",
        runWhen: [{ argument: "box or folder", operator: "oneOf", value: ["inbox"] }],
        neverWhen: [],
      },
    ],
  });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "May consult: Intake⟨U+202E⟩txt",
    'Runs without asking, as on the original: Mail › send, when "to" ends with "@firm.example", unless "cc" is "a or b", "Paris\\" or \\"Lyon", or "wire  transfer"',
    'Runs without asking, as on the original: Pay › send, unless "amount" is at least 4e-21',
    'Runs without asking, as on the original: Mail › read, when "box or folder" is "inbox"',
  ]);
});

test("none of a list is said as none, and a card that grants nothing of the kind, or isn't a copy's, shows nothing", () => {
  // A copy's: the tables and agents the approver may not know of are counted, never named.
  show("agents_duplicate", { bundles: [], tables: [], managersOnlyTables: 1, consultMode: "whitelist", consults: ["Drafting"], privateConsults: 2 });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "What its Jobs may do: nothing through Dispand's own tools",
    "Tables: none",
    "Also opens 1 table only managers open, not named here",
    "May consult: Drafting",
    "May consult 2 private agents, not named here",
  ]);
  cleanup();
  show("agents_create", { bundles: ["data"] });
  expect(screen.queryAllByRole("listitem")).toEqual([]);
});

test("a copy that may consult only agents it can't name, or none, says only what it may", () => {
  show("agents_duplicate", { consultMode: "whitelist", consults: [], privateConsults: 0, tools: ["Case law"] });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Tools: Case law"]);
  cleanup();
  show("agents_duplicate", { consultMode: "whitelist", consults: [], privateConsults: 1, tools: ["Case law"] });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Tools: Case law", "May consult 1 private agent, not named here"]);
});

test("one that escalates to every member says so, a right without a word of its own is named as it is, and what it is told folds away", () => {
  show("agents_duplicate", { bundles: ["custom"], escalateMode: "auto", instructions: "Read the file." });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["What its Jobs may do: custom", "May escalate: every member with a profile"]);
  expect(screen.getByText("What it is told")).toBeTruthy();
  expect(screen.getByText("Read the file.")).toBeTruthy();
  cleanup();
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <ProposalGrants item={{ tool: "agents_duplicate" }} />
    </I18nextProvider>,
  );
  expect(screen.queryByRole("list")).toBeNull();
});

test("an unlink's card names the triggers it detaches and counts the decisions that go, or says none follows", () => {
  const unlink = (detaches?: object) =>
    render(
      <I18nextProvider i18n={createI18n("en")}>
        <ProposalGrants item={{ tool: "agents_unlink", shown: detaches && { detaches } }} />
      </I18nextProvider>,
    );
  unlink({ triggers: ["Matter changed", "Weekly"], decisions: 2 });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "Its triggers from the plugin stop following it too: Matter changed and Weekly",
    "2 decisions waiting on the plugin go with them",
  ]);
  cleanup();
  unlink({ triggers: [], decisions: 0 });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["No trigger of it follows the plugin"]);
  cleanup();
  unlink();
  expect(screen.queryByRole("list")).toBeNull();
});

test("a whitelist the reader may name none of says only how many it holds, and an empty one that nobody was picked", () => {
  show("agents_duplicate", { escalateMode: "whitelist", escalations: [], otherEscalations: 2 });
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toContain("May escalate to 2 more people, not named here");
  expect(screen.queryByText("May escalate: nobody picked")).toBeNull();
  cleanup();
  show("agents_duplicate", { escalateMode: "whitelist", escalations: [], otherEscalations: 0 });
  expect(screen.getByText("May escalate: nobody picked")).toBeTruthy();
});
