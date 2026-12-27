import type { PluginContext } from "./common.ts";
import { call } from "@orpc/server";
import { tools as toolProcedures } from "../tools/procedures.ts";
import { triggers as triggerProcedures } from "../triggers/procedures.ts";
import type { ElementKind } from "./overrides.ts";

/**
 * Writes fields of one of a plugin's tools or triggers through the element's own update, as a person's change on its page would be:
 * checked, and recorded as an override when it isn't the plugin's value.
 */
export async function writeFields(context: PluginContext, kind: ElementKind, id: string, values: Record<string, unknown>): Promise<{ overridden: string[] }> {
  if (kind === "tool") return { overridden: (await call(toolProcedures.update, { id, ...values }, { context: context as never })).overridden };
  return { overridden: (await call(triggerProcedures.update, { id, ...values }, { context: context as never })).overridden };
}
