import { expect, test } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { templateRows } from "./PluginUpdate.tsx";

test("a template's change reads as an agent's field under the template's name, and tables left out read as all of them", () => {
  const t = createI18n("en").getFixedT(null, "plugins");
  const rows = templateRows(t, [
    { template: "Intake", field: "tables", class: "widening", before: ["Clients"], after: null },
    { template: "Intake", field: "skills", class: "wording", before: ["research", "drafting"], after: ["research"] },
    { template: "Intake", field: "consultMode", class: "widening", before: null, after: "auto" },
  ]);
  const name = "Template “Intake”, for agents made from it next";
  expect(rows).toEqual([
    { key: "template:Intake:tables", kind: "agent", id: "", name, field: "dataTables", class: "widening", before: ["Clients"], after: "all of them" },
    {
      key: "template:Intake:skills",
      kind: "agent",
      id: "",
      name,
      field: "skillPackageIds",
      class: "wording",
      before: ["research", "drafting"],
      after: ["research"],
    },
    // A field an agent's form names as the template does stays so, and only tables read null as all.
    { key: "template:Intake:consultMode", kind: "agent", id: "", name, field: "consultMode", class: "widening", before: null, after: "auto" },
  ]);
});
