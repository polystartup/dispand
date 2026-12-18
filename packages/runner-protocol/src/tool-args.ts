import { z } from "zod";
import { ID, string } from "./bounds.ts";

/** A tool call's arguments a chat row keeps (protocol 48): the rest are left out. */
export const MAX_TOOL_ARGS = 30;
/** One argument's value, in characters: a longer one keeps its start and is marked `cut`. */
export const MAX_TOOL_ARG = 10_000;

/**
 * One argument of a tool call as a chat row shows it: its name, its value as text (JSON for anything but a
 * string). `cut`: the value was longer than `MAX_TOOL_ARG`. Content of the conversation, as its messages are.
 */
export const ToolArg = z.object({ name: string(ID), value: string(MAX_TOOL_ARG), cut: z.literal(true).optional() });
export type ToolArg = z.infer<typeof ToolArg>;

/** The fields that say what a call does, by name: the first one an input has goes first, where a row shows it. */
const HEADLINE = ["command", "file_path", "notebook_path", "pattern", "query", "url", "path", "description"];

/** JSON this long or shorter is indented: indenting a deeply nested value multiplies its size. */
const INDENTED_UP_TO = 2_000;

/**
 * A tool call's input as its arguments: its first `MAX_TOOL_ARGS` fields in order, its `HEADLINE` field first; anything
 * but an object is one argument, `input`. Values not cut: who sends them cuts them (`cutToolArgs`), after taking out
 * what must not show.
 */
export function toolArgs(input: unknown): ToolArg[] {
  if (input === undefined || input === null) return [];
  const fields = typeof input === "object" && !Array.isArray(input) ? Object.entries(input as Record<string, unknown>) : [["input", input] as const];
  const head = HEADLINE.find((name) => fields.some(([key]) => key === name));
  const ordered = head ? [...fields.filter(([key]) => key === head), ...fields.filter(([key]) => key !== head)] : fields;
  return ordered.slice(0, MAX_TOOL_ARGS).flatMap(([name, value]) => {
    if (typeof value === "string") return [{ name, value }];
    const json = JSON.stringify(value);
    if (json === undefined) return [];
    return [{ name, value: json.length <= INDENTED_UP_TO ? JSON.stringify(value, null, 2) : json }];
  });
}

/**
 * `args` within the protocol's bounds: the first `MAX_TOOL_ARGS`, names and values cut to their maxima (a cut value
 * marked), NUL and lone surrogates replaced with U+FFFD as Postgres needs. `fit` cuts a string; the runner's own also
 * fits a frame.
 */
export function cutToolArgs(args: ToolArg[], fit: (s: string, max: number) => string = storableCut): ToolArg[] {
  return args.slice(0, MAX_TOOL_ARGS).map(({ name, value, cut }) => {
    const kept = fit(value, MAX_TOOL_ARG);
    // A storable form replaces characters one for one: a shorter one was cut.
    return { name: fit(name, ID), value: kept, ...(cut || kept.length < value.length ? { cut: true as const } : {}) };
  });
}

function storableCut(s: string, max: number): string {
  return s.slice(0, max).toWellFormed().replaceAll("\u0000", "�");
}
