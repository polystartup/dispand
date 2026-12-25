import { z } from "zod";

// A write tool refuses a field it doesn't have, by name: dropped in silence, its agent would be told the call set it.
// Only the tool's input is strict: the procedure behind it, which the app and published pages call too, stays as it is.

type Def = {
  type: string;
  error?: unknown;
  checks?: z.core.$ZodCheck[];
  shape: Record<string, z.ZodType>;
  element: z.ZodType;
  valueType: z.ZodType;
  innerType: z.ZodType;
  options: z.ZodType[];
  discriminator?: string;
  in: z.ZodType;
  out: z.ZodType;
};

/** `schema` with these parts of its definition replaced: its checks and its description stay. */
function rebuilt<T extends z.ZodType>(schema: T, parts: object): T {
  const copy = schema.clone({ ...schema._zod.def, ...parts } as never);
  const meta = schema.meta();
  return meta ? copy.meta(meta) : copy;
}

const widening = new WeakSet<z.ZodType>();
/** Marks a field that, left out, allows more (every table, any model) or drops a guard: a tool refuses its null, which may have meant none. */
export function widensWhenAbsent<T extends z.ZodType>(field: T): T {
  widening.add(field);
  return field;
}

/**
 * A null given for a field that may be left out and takes no null is that field left out: some models send every field.
 * Never for one marked `widensWhenAbsent`.
 */
function nullAsAbsent(field: z.ZodType): z.ZodType {
  if (field._zod.optin === undefined || field.safeParse(null).success) return field;
  return z.preprocess((value) => (value === null ? undefined : value), field);
}

/** Such a null leaves its key behind as undefined: what is stored, compared and merged holds only what was given. */
const withoutAbsent = z.overwrite((given: Record<string, unknown>) => Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)));

/** A plain union with no words of its own says only "Invalid input": names the unknown field when it is all that is wrong with one of its options. */
const unknownInUnion: z.core.$ZodErrorMap = (issue) =>
  (issue as unknown as { errors?: z.core.$ZodIssue[][] }).errors?.find(
    (option) => option.length > 0 && option.every((i) => i.code === "unrecognized_keys"),
  )?.[0]!.message;

const closedInputs = new WeakSet<z.ZodType>();
/** Whether `strictInput` made this input. Such a tool never goes to a provider in strict mode: what it refuses is refused here. */
export const madeStrict = (input: z.ZodType): boolean => closedInputs.has(input);

/** A write tool's input: `schema`, whose every object, nested ones included, refuses a field it doesn't have. */
export function strictInput<T extends z.ZodType>(schema: T): T {
  const input = closed(schema);
  closedInputs.add(input);
  return input;
}

function closed<T extends z.ZodType>(schema: T): T {
  const def = schema._zod.def as unknown as Def;
  switch (def.type) {
    case "object": {
      const shape = Object.fromEntries(
        Object.entries(def.shape).map(([name, field]) => [name, widening.has(field) ? strictInput(field) : nullAsAbsent(strictInput(field))]),
      );
      return rebuilt(schema, { shape, catchall: z.never(), checks: [...(def.checks ?? []), withoutAbsent] });
    }
    case "array":
      return rebuilt(schema, { element: strictInput(def.element) });
    case "record":
      return rebuilt(schema, { valueType: strictInput(def.valueType) });
    case "union":
      return rebuilt(schema, {
        options: def.options.map((option) => strictInput(option)),
        ...(def.discriminator || def.error ? {} : { error: unknownInUnion }),
      });
    case "optional":
    case "nullable":
    case "default":
      return rebuilt(schema, { innerType: strictInput(def.innerType) });
    case "pipe":
      return rebuilt(schema, { in: strictInput(def.in), out: strictInput(def.out) });
    default:
      return schema;
  }
}
