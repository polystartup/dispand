import { z } from "zod";

/** The most characters of a text, or items of a list, a procedure's schema takes: its number is there alone. */
export function maxOf(schema: z.core.$ZodType): number {
  if (schema instanceof z.core.$ZodPipe) return maxOf(schema._zod.def.in);
  if (schema instanceof z.core.$ZodDefault || schema instanceof z.core.$ZodOptional) return maxOf(schema._zod.def.innerType);
  for (const check of schema._zod.def.checks ?? []) {
    const { def } = check._zod;
    if (def.check === "max_length") return (def as z.core.$ZodCheckMaxLengthDef).maximum;
  }
  throw new Error("This schema has no maximum");
}
