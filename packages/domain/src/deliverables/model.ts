import { z } from "zod";
import { canonicalHash } from "../platform/approvals.ts";

// A mail draft as Dispand reads and writes it. Only plain text is edited here: a draft with formatting or
// attachments is read and reviewed, and edited or sent from the mail app (`editable`).

const address = z.string().trim().min(3).max(320);
/** At most 100 recipients a field, as Gmail sends. */
const recipients = z.array(address).max(100);

export const DraftContent = z.strictObject({
  to: recipients,
  cc: recipients,
  bcc: recipients,
  subject: z.string().max(998),
  /** The plain-text body; for a formatted draft, its text as the mailbox gives it. */
  body: z.string().max(500_000),
  /** Whether the draft has formatting (an HTML body): it is then read-only here. */
  html: z.boolean(),
  /** Its attachments, by name and size only: a draft that has any is read-only here. */
  attachments: z.array(z.strictObject({ name: z.string().max(255), size: z.number().int().nonnegative() })).max(100),
  /** A reply's threading headers, as read: kept on every save and send so it stays in its thread. */
  reply: z.strictObject({ inReplyTo: z.string().max(998), references: z.string().max(8000) }).optional(),
});
export type DraftContent = z.infer<typeof DraftContent>;

/** What a person or an agent may change: the rest is the mailbox's. */
export const DraftEdit = DraftContent.pick({ to: true, cc: true, bcc: true, subject: true, body: true });
export type DraftEdit = z.infer<typeof DraftEdit>;

/** The content's hash, what a version is compared by alongside its revision: key order and surrounding space aside. */
export const contentHash = (content: DraftContent) => canonicalHash({ ...content, body: content.body.replace(/\s+$/, "") });

/** `edit` over what the person can't change of `base`: a reply stays a reply. */
export const edited = (edit: DraftEdit, base: DraftContent | null): DraftContent => ({
  ...edit,
  html: false,
  attachments: [],
  ...(base?.reply ? { reply: base.reply } : {}),
});

/** Whether Dispand may change and send this draft itself: plain text, no attachments. */
export const editable = (content: DraftContent) => !content.html && content.attachments.length === 0;

/** Every recipient, To, Cc and Bcc: what a send's confirmation lists, and its Audit row counts. */
export const recipientCount = (content: DraftContent) => content.to.length + content.cc.length + content.bcc.length;
