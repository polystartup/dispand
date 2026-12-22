import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { tools } from "../db/schema.ts";
import type { MailboxOf } from "./mailbox.ts";
import type { DraftContent, DraftEdit } from "./model.ts";
import { type Mailbox, MailboxError, type SentMail } from "./provider.ts";

/**
 * A mailbox in memory, for tests: drafts with a revision that changes at every replacement, as Gmail's message id does.
 * `edit` changes a draft as the mail app would; `next` makes the next call fail as the test says (`lost`: the write
 * lands but its answer is lost).
 */
export function fakeMailbox(account = "office@firm.example") {
  const drafts = new Map<string, { revision: string; content: DraftContent }>();
  const sent: (SentMail & { mark: string | null; draftId: string; content: DraftContent })[] = [];
  const failing: { failure?: MailboxError["failure"] | "lost"; reason?: string; on?: string } = {};
  const state = { account, calls: [] as string[] };
  /** Throws the failure set for the next call, once; `lost` lets the write happen first. */
  const gate = (name: string, write: () => void = () => {}) => {
    state.calls.push(name);
    const { failure, reason, on } = failing;
    if (on && on !== name) return write();
    delete failing.failure;
    delete failing.reason;
    delete failing.on;
    if (failure === "lost") {
      write();
      throw new MailboxError("unknown");
    }
    if (failure) throw new MailboxError(failure, reason);
    write();
  };
  const mailbox: Mailbox = {
    async account() {
      state.calls.push("account");
      return state.account;
    },
    async read(draftId) {
      gate("read");
      const draft = drafts.get(draftId);
      return draft ? structuredClone(draft) : null;
    },
    async create(edit: DraftContent) {
      const draftId = `d_${randomUUID()}`;
      const draft = { revision: `m_${randomUUID()}`, content: structuredClone(edit) };
      gate("create", () => drafts.set(draftId, draft));
      return { draftId, ...structuredClone(draft) };
    },
    async update(draftId, edit: DraftContent) {
      if (!drafts.has(draftId)) throw new MailboxError("refused", "gone");
      const revision = `m_${randomUUID()}`;
      gate("update", () => drafts.set(draftId, { revision, content: structuredClone(edit) }));
      return { revision };
    },
    async send(draftId, edit, _threadId, mark) {
      if (!drafts.has(draftId)) throw new MailboxError("refused", "gone");
      const mail = { messageId: `m_${randomUUID()}`, at: new Date(), mark, draftId, content: structuredClone(edit) };
      gate("send", () => {
        drafts.delete(draftId);
        sent.push(mail);
      });
      return { messageId: mail.messageId, at: mail.at };
    },
    async findSent(mark) {
      gate("findSent");
      const mail = sent.find((m) => m.mark === mark);
      return mail ? { messageId: mail.messageId, at: mail.at } : null;
    },
    async sentFromDraft(draftId) {
      gate("sentFromDraft");
      const mail = sent.find((m) => m.draftId === draftId && m.mark === null);
      return mail ? { messageId: mail.messageId, at: mail.at } : null;
    },
  };
  return {
    mailbox,
    state,
    drafts,
    sent,
    /** The next call (of `on`, when given) fails so. */
    next(failure: NonNullable<typeof failing.failure>, { reason, on }: { reason?: string; on?: string } = {}) {
      Object.assign(failing, { failure, reason, on });
    },
    /** An edit made in the mail app: a new revision. */
    edit(draftId: string, change: Partial<DraftEdit>) {
      const draft = drafts.get(draftId)!;
      drafts.set(draftId, { revision: `m_${randomUUID()}`, content: { ...draft.content, ...change } });
    },
    /** The draft sent from the mail app as it is. */
    sendFromApp(draftId: string) {
      const draft = drafts.get(draftId)!;
      drafts.delete(draftId);
      sent.push({ messageId: `m_${randomUUID()}`, at: new Date(), mark: null, draftId, content: draft.content });
    },
  };
}

/**
 * Development only (`DISPAND_FAKE_MAILBOX=1`, never in a production build, `apps/web/src/server/config.ts`): each tool's
 * mailbox in memory, signed in by whoever added the tool, so an end-to-end test drafts, reviews and sends with no Gmail.
 */
export function fakeMailboxes(): MailboxOf {
  const boxes = new Map<string, ReturnType<typeof fakeMailbox>>();
  return async ({ db }, toolId) => {
    if (!toolId) return null;
    const [row] = await db.select({ ownerId: tools.ownerId }).from(tools).where(eq(tools.id, toolId));
    if (!row) return null;
    if (!boxes.has(toolId)) boxes.set(toolId, fakeMailbox());
    return { mailbox: boxes.get(toolId)!.mailbox, signer: async () => row.ownerId };
  };
}
