import { type Message, say } from "../messages/index.ts";
import type { FieldDefinition, PrimitiveDefinition } from "./definitions.ts";

/** Whether two names of a plugin's are one: capitals aside. */
export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What is wrong with a definition's fields, each alone and together. */
export function fieldsProblem(fields: FieldDefinition[]): Message | null {
  const names = new Set<string>();
  for (const f of fields) {
    if (names.has(f.name.toLowerCase())) return say("notImported.twoFields", { field: f.name });
    names.add(f.name.toLowerCase());
    if ((f.type === "reference") !== (f.references !== undefined)) return say("notImported.referenceField", { field: f.name });
    if (f.choices?.length && f.type !== "single-select") return say("notImported.choicesField", { field: f.name });
  }
  return null;
}

/** What is wrong with a primitive's definition whatever the rest of its plugin holds. */
export function shapeProblem(p: PrimitiveDefinition): Message | null {
  const problem = fieldsProblem(p.fields);
  if (problem || !p.parent) return problem;
  if (!p.primitive) return say("notImported.parentNeedsPrimitive");
  const field = p.fields.find((f) => sameName(f.name, p.parent!.field));
  if (field?.type !== "reference") return say("notImported.parentNotReference", { field: p.parent.field });
  return sameName(field.references!, p.name) ? say("notImported.ownParent") : null;
}
