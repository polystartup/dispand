import { ID } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { deliverables } from "../db/schema.ts";
import type { Out } from "../engine/views.ts";
import { sentence } from "../messages/index.ts";
import { exposedTools } from "../platform/exposed.ts";
import type { JobIdentity, PlatformApp, ToolResult } from "../platform/call.ts";
import type { PlatformTool } from "../platform/tools.ts";
import { act, createDeliverable, readDeliverable, saveDeliverable } from "./drafts.ts";
import { mailboxOf } from "./mailbox.ts";
import { DraftEdit } from "./model.ts";
import { requestReview } from "./reviews.ts";
import { deliverableView, refusalOf, told } from "./views.ts";

// A Job's mail drafts for review (`deliverables/drafts.ts`): it makes one through a Gmail tool of its agent's, reads it
// as the mailbox has it now (with the decision on each version), saves a version naming the one it edits, and asks its
// person to review one. Only its own run's: any other id is "Not found". It never sends: a person does, from Dispand.

const NOT_FOUND = "Not found";
const Id = z.string().min(1).max(ID);
/** A draft's fields as an agent gives them: Cc and Bcc may be left out. */
const Fields = DraftEdit.extend({ cc: DraftEdit.shape.cc.default([]), bcc: DraftEdit.shape.bcc.default([]) });

const CreateInput = Fields.extend({ toolId: Id, threadId: z.string().min(1).max(256).optional() });
const GetInput = z.strictObject({ id: Id });
const SaveInput = Fields.extend({ id: Id, base: z.number().int().positive() });
const ReviewInput = z.strictObject({ id: Id, version: z.number().int().positive(), message: z.string().trim().min(1).max(2000).optional() });

const refused = (r: Parameters<typeof refusalOf>[0]): ToolResult => ({ ok: false, error: sentence(refusalOf(r)) });

/** The Job's own deliverable `id`, or none. */
async function own(app: PlatformApp, job: JobIdentity, id: string) {
  const [row] = await app.db
    .select()
    .from(deliverables)
    .where(and(eq(deliverables.id, id), eq(deliverables.runId, job.runId)));
  return row;
}

/** Writing a draft is the tool's `create_draft` action: the Job may only when its agent has the tool now and that action runs unasked for it, as when it calls it. */
const drafts = async (app: PlatformApp, job: JobIdentity, toolId: string) =>
  (await exposedTools(app.db, job)).some((t) => t.toolId === toolId && t.action === "create_draft" && !t.ask);
const NO_DRAFTS =
  "Not a Gmail tool of yours whose drafts are made without asking: give the id of the catalog's Gmail tool, as tools_list names it. If its Create a draft action asks first, use that action instead.";

async function create(app: PlatformApp, job: JobIdentity, input: z.infer<typeof CreateInput>): Promise<ToolResult> {
  const { toolId, threadId, ...edit } = input;
  const box = (await drafts(app, job, toolId)) ? await mailboxOf(app, toolId) : null;
  if (!box) return { ok: false, error: NO_DRAFTS };
  const made = await createDeliverable({ db: app.db, mailbox: box.mailbox }, job, { toolId, edit, threadId: threadId ?? null });
  if (!made.ok) return refused(made);
  await told(app.engine, app.db, job.runId, []);
  return {
    ok: true,
    output: {
      id: made.deliverable.id,
      version: 1,
      next: "The draft is in Gmail. Ask your person to review it with deliverables_request_review; they send it, never you.",
    },
  };
}

async function get(app: PlatformApp, job: JobIdentity, { id }: z.infer<typeof GetInput>): Promise<ToolResult> {
  const row = await own(app, job, id);
  if (!row) return { ok: false, error: NOT_FOUND };
  const box = await mailboxOf(app, row.toolId);
  const out: Out[] = [];
  const read = await readDeliverable({ db: app.db, mailbox: box?.mailbox ?? null, out }, id);
  await told(app.engine, app.db, job.runId, out);
  return read ? { ok: true, output: await deliverableView(app.db, read) } : { ok: false, error: NOT_FOUND };
}

async function save(app: PlatformApp, job: JobIdentity, input: z.infer<typeof SaveInput>): Promise<ToolResult> {
  const { id, base, ...edit } = input;
  const row = await own(app, job, id);
  if (!row) return { ok: false, error: NOT_FOUND };
  // A removed tool says so below (noTool).
  if (row.toolId && !(await drafts(app, job, row.toolId))) return { ok: false, error: NO_DRAFTS };
  const box = await mailboxOf(app, row.toolId);
  const out: Out[] = [];
  const saved = await saveDeliverable({ db: app.db, mailbox: box?.mailbox ?? null, out }, id, { type: "job", runId: job.runId }, { base, edit });
  await told(app.engine, app.db, job.runId, out);
  return saved.ok ? { ok: true, output: { version: saved.version.number } } : refused(saved);
}

async function review(app: PlatformApp, job: JobIdentity, { id, version, message }: z.infer<typeof ReviewInput>): Promise<ToolResult> {
  const row = await own(app, job, id);
  if (!row) return { ok: false, error: NOT_FOUND };
  // As the mailbox has it now: an edit made there is the latest version, which is the one to ask about.
  const box = await mailboxOf(app, row.toolId);
  const out: Out[] = [];
  await readDeliverable({ db: app.db, mailbox: box?.mailbox ?? null, out }, id);
  const asked = await act("review", id, () => requestReview(app.db, job.runId, id, { version, ...(message ? { message } : {}) }, out));
  await told(app.engine, app.db, job.runId, out);
  if (asked.ok)
    return {
      ok: true,
      output: { questionId: asked.questionId, next: "Your person is asked. Read the decision and any feedback later with deliverables_get." },
    };
  if (asked.refusal === "open") return { ok: false, error: sentence({ key: "deliverables.reviewOpen", values: { version: asked.open! } }) };
  return refused(asked.refusal === "changed" ? { refusal: "changed", latest: asked.latest! } : { refusal: asked.refusal });
}

/** Every Job's, for its own run's drafts. */
const every = () => true;
export const DELIVERABLE_TOOLS: PlatformTool[] = [
  {
    path: "",
    name: "deliverables_create",
    bundle: null,
    available: every,
    description:
      "Makes a mail draft for your person to review, in a Gmail tool of yours (toolId, as tools_list names it): To, Cc, Bcc, Subject and a plain-text Body; threadId to reply in a Gmail thread. It is version 1 of a deliverable. You never send it: your person does, from Dispand.",
    input: CreateInput,
    tables: async () => [],
    run: (app, job, input) => create(app, job, input as never),
  },
  {
    path: "",
    name: "deliverables_get",
    bundle: null,
    available: every,
    description:
      "Gives a mail draft you made, by its id, as Gmail has it now (an edit made there is a new version): its state (draft, sent, sentElsewhere, gone), its versions newest first with their content, the review decision on each (reviewed, or changes with the feedback), and the review request still open.",
    input: GetInput,
    tables: async () => [],
    run: (app, job, input) => get(app, job, input as never),
  },
  {
    path: "",
    name: "deliverables_save",
    bundle: null,
    available: every,
    description:
      "Saves a new version of a mail draft you made: base is the version you edited (deliverables_get), and every field as it should read. Refused when the draft changed since (saved by someone, or edited in Gmail): read it again and edit its latest version. Saving answers no review request.",
    input: SaveInput,
    tables: async () => [],
    run: (app, job, input) => save(app, job, input as never),
  },
  {
    path: "",
    name: "deliverables_request_review",
    bundle: null,
    available: every,
    description:
      "Asks your person to review a version of a mail draft you made (its latest), with an optional message. One request at a time per draft. Their decision, and any feedback, comes with the draft (deliverables_get).",
    input: ReviewInput,
    tables: async () => [],
    run: (app, job, input) => review(app, job, input as never),
  },
];
