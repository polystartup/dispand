import { z } from "zod";

// What a Job reading a plugin's release notes may write (`plugins/release-notes-job.ts`), apart so the platform's tools,
// which the reading imports, can name it.

/** A fix's text at most: an agent's instructions are longer than any other field. */
const MAX_VALUE = 20_000;

/** What `notes_propose` takes: a fixed shape of text edits, nothing else. */
export const NotesProposeInput = z.strictObject({
  outcome: z.string().trim().min(1).max(120).describe("What the person gets once they approve, as a short title"),
  difference: z.string().trim().min(1).max(300).describe("One sentence: what the change in the plugin breaks for them today, and what approving changes"),
  edits: z
    .array(
      z.strictObject({
        use: z.string().max(80).describe("The use to change, as listed: agent:<id>, trigger:<id> or workflow:<id>"),
        field: z.string().max(80).describe("instructions for an agent or a trigger; step:<step id> for a workflow's agent step"),
        value: z.string().max(MAX_VALUE).describe("The field's whole new text"),
        answers: z.string().max(80).describe("The changed element this edit answers, as listed (<kind>:<id>)"),
      }),
    )
    .min(1)
    .max(20),
});

/** The tool each kind of use is changed with, as its owner's own edit would be. */
export const TOOL_OF = { agent: "agents_update", trigger: "triggers_update", workflow: "workflows_save" } as const;
/** The tools a fix may be made with: never one only a manager may approve, never one that adds what an agent may do. */
export const FIX_TOOLS: readonly string[] = Object.values(TOOL_OF);
