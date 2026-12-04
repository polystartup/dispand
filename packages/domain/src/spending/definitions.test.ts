import { expect, test } from "vitest";
import { z } from "zod";
import { AgentFields } from "../agents/procedures.ts";
import { AgentFrontmatter, PrimitiveDefinition, TriggerDefinition } from "../plugins/definitions.ts";
import { TriggerConfig, TriggerFields } from "../triggers/model.ts";

// A budget or a limit per Job is a person's setting (Settings › Spending), never part of what an
// agent, a trigger or a plugin defines: a definition copied or installed can't set what it may spend.

/** Every property name a JSON schema takes, at any depth. */
function fieldsOf(schema: unknown, out = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object") return out;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && value && typeof value === "object") for (const name of Object.keys(value)) out.add(name);
    fieldsOf(value, out);
  }
  return out;
}

test("definitions › no agent, trigger or plugin component schema has a budget or limit field", () => {
  const schemas = { AgentFields, TriggerFields, TriggerConfig, AgentFrontmatter, TriggerDefinition, PrimitiveDefinition };
  for (const [name, schema] of Object.entries(schemas)) {
    const fields = [...fieldsOf(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }))];
    expect(fields.length, name).toBeGreaterThan(0);
    expect(
      fields.filter((f) => /budget|limit|spend/i.test(f)),
      name,
    ).toEqual([]);
  }
});
