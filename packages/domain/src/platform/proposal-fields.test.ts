import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { callOf, owner, parse, where } from "../test-support-source.ts";
import { ALL_TOOLS } from "./call.ts";
import { FIELD_EFFECTS, FieldWalk } from "./proposal-fields.ts";
import { proposable } from "./proposals.ts";

// A name in a proposal stands for the field the items before it leave (`FieldWalk`). These tests fail on a write a
// proposal may list whose effect on fields isn't said, and on a new place that writes fields, so whoever adds one says it.

const SRC = join(import.meta.dirname, "..");

test("every write a proposal may list says what it does to fields", () => {
  expect(Object.keys(FIELD_EFFECTS).sort()).toEqual(
    ALL_TOOLS.filter(proposable)
      .map((t) => t.name)
      .sort(),
  );
});

const status = { id: "fld_s", name: "Status", type: "single-select" as const, choices: [{ id: "c_1", label: "Open" }] };
const names = (walk: FieldWalk) => walk.fieldsOf("tbl_t", [status]).map((f) => f.name);

/** For each write whose items change fields, what the walk reads once one is applied, as its call leaves them. */
const SCENARIOS: Record<string, (walk: FieldWalk) => void> = {
  tables_create: (walk) => {
    walk.apply({ tool: "tables_create", input: { name: "Matters" } }, 0);
    expect(walk.fieldsOf({ $item: 0 })).toEqual([{ name: "Name", type: "text", choices: [], ref: { $item: 0, $field: "Name" } }]);
  },
  fields_create: (walk) => {
    walk.apply({ tool: "fields_create", input: { tableId: "tbl_t", name: "Phone", type: "text" } }, 0);
    expect(names(walk)).toEqual(["Status", "Phone"]);
    expect(walk.madeBy({ $item: 0 })).toEqual([0]);
  },
  fields_update: (walk) => {
    walk.apply({ tool: "fields_update", input: { id: "fld_s", name: "State", choices: [{ id: "c_1", label: "Closed" }] } }, 0);
    expect(walk.fieldOf("fld_s", status)).toMatchObject({ name: "State", choices: [{ id: "c_1", label: "Closed" }] });
    expect(walk.madeBy("fld_s")).toEqual([0]);
  },
  fields_retype: (walk) => {
    walk.apply({ tool: "fields_retype", input: { id: "fld_s", type: "text", dryRun: false } }, 0);
    expect(walk.fieldOf("fld_s", status)).toMatchObject({ type: "text", choices: [] });
    // Back to a choice field, its choices are made from its values: known once it is made.
    walk.apply({ tool: "fields_retype", input: { id: "fld_s", type: "single-select", dryRun: false } }, 1);
    expect(walk.fieldOf("fld_s", status)).toMatchObject({ type: "single-select", choices: null });
  },
  fields_delete: (walk) => {
    walk.apply({ tool: "fields_delete", input: { id: "fld_s" } }, 0);
    expect(names(walk)).toEqual([]);
  },
  tables_delete: (walk) => {
    walk.apply({ tool: "tables_delete", input: { id: "tbl_t" } }, 0);
    expect(names(walk)).toEqual([]);
  },
  tables_set_primitive: (walk) => {
    walk.apply({ tool: "tables_set_primitive", input: { id: "tbl_t", primitive: true } }, 0);
    expect(walk.openedBy("tbl_t")).toBeUndefined();
    walk.apply({ tool: "tables_set_primitive", input: { id: "tbl_t", primitive: true, parent: { tableId: "tbl_p", required: false } } }, 1);
    expect(walk.openedBy("tbl_t")).toBe(1);
  },
};

test("each write that changes fields leaves them, for the items after it, as its call will", () => {
  const changing = Object.entries(FIELD_EFFECTS).filter(([, effect]) => effect !== null);
  expect(Object.keys(SCENARIOS).sort()).toEqual(changing.map(([tool]) => tool).sort());
  for (const scenario of Object.values(SCENARIOS)) scenario(new FieldWalk());
});

/** Each function that writes the fields table, and the write a proposal lists for it, or why a proposal can't list it. */
const WRITERS: Record<string, string> = {
  "data/rows.ts#importNew": "a person's import into a new table, refused to a Job, which no item can name",
  "data/tables.ts#create": "tables_create",
  "data/tables.ts#createField": "fields_create",
  "data/tables.ts#removeFieldIn": "fields_delete",
  "data/tables.ts#reorder": "fields_reorder",
  "data/tables.ts#retypeIn": "fields_retype",
  "data/tables.ts#setPrimitive": "tables_set_primitive",
  "data/tables.ts#updateFieldIn": "fields_update",
  "plugins/uninstall-procedures.ts#removeElements": "a person's uninstall, of a plugin's own tables, which no item can name",
};

test("every function that writes fields is a write whose effect a proposal knows", () => {
  const found: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.(test|eval)\.ts$|test-support|^db\//.test(file)) continue;
    const text = readFileSync(join(SRC, file), "utf8");
    if (!text.includes("db/schema.ts")) continue;
    const aliases = new Set<string>();
    const visit = (node: ts.Node) => {
      if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "fields") {
        const from = (node.parent.parent.parent as ts.ImportDeclaration).moduleSpecifier.getText();
        if (from.includes("db/schema.ts")) aliases.add(node.name.text);
      }
      // `import * as schema`: written as `schema.fields`.
      if (ts.isNamespaceImport(node) && (node.parent.parent as ts.ImportDeclaration).moduleSpecifier.getText().includes("db/schema.ts"))
        aliases.add(`${node.name.text}.fields`);
      if (ts.isIdentifier(node) && ["insert", "update", "delete"].includes(node.text) && ts.isPropertyAccessExpression(node.parent)) {
        if (aliases.has(callOf(node)?.arguments?.[0]?.getText() ?? "")) found.push(`${file}#${owner(node)?.path ?? `? (${where(node)})`}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(join(SRC, file), text));
  }
  expect([...new Set(found)].sort()).toEqual(Object.keys(WRITERS).sort());
  for (const tool of Object.values(WRITERS)) if (/^[a-z]+_[a-z_]+$/.test(tool)) expect(FIELD_EFFECTS, tool).toHaveProperty(tool);
});
