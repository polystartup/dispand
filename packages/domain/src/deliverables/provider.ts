import type { DraftContent } from "./model.ts";

// What a mailbox offers deliverables (`drafts.ts`): read a draft with a revision marker, replace its content, send
// given content. None of these can be refused because the draft changed since it was read (Gmail has no precondition):
// the check is made just before, on the deliverable's turn, and the window left is documented (`docs/security/services.md`).

/**
 * How a call ended when it didn't answer:
 * - `signIn`: the mailbox refused the tool's sign-in (expired, revoked);
 * - `unreachable`: a read that got no answer;
 * - `refused`: the mailbox refused the write, and nothing changed (`reason`: a kind, never its words);
 * - `unknown`: a write whose answer was lost (timeout, connection cut): it may still land.
 */
export type MailboxFailure = "signIn" | "unreachable" | "refused" | "unknown";

export class MailboxError extends Error {
  constructor(
    readonly failure: MailboxFailure,
    /** A short kind for a refusal (`recipient`, `quota`, `tooLarge`, `invalid`): never the mailbox's words. */
    readonly reason?: string,
  ) {
    super(`mailbox ${failure}${reason ? ` (${reason})` : ""}`);
    this.name = "MailboxError";
  }
}

/** A draft as read: its revision marker (Gmail: the message id, which changes with every replacement) and its content. */
export type ReadDraft = { revision: string; content: DraftContent };

/** A sent message found in the mailbox. */
export type SentMail = { messageId: string; at: Date };

export interface Mailbox {
  /** The address the tool is signed in as now. */
  account(): Promise<string>;
  /** The draft now, or null once it is gone (sent or deleted). */
  read(draftId: string): Promise<ReadDraft | null>;
  /** Makes a draft, in `threadId` when it is a reply. */
  create(content: DraftContent, threadId: string | null): Promise<{ draftId: string; revision: string; content: DraftContent }>;
  /** Replaces the draft's content (keeping its thread); answers with its new revision. */
  update(draftId: string, content: DraftContent, threadId: string | null): Promise<{ revision: string }>;
  /**
   * Sends exactly `content` as the draft, which the mailbox then removes from its drafts. `mark` is the message's
   * `Message-ID`, by which `findSent` finds it when the answer was lost.
   */
  send(draftId: string, content: DraftContent, threadId: string | null, mark: string): Promise<SentMail>;
  /** The sent message with `Message-ID` `mark`, if any. */
  findSent(mark: string): Promise<SentMail | null>;
  /** The sent message the draft became when it was sent from the mail app, if the mailbox can tell. */
  sentFromDraft(draftId: string, last: ReadDraft): Promise<SentMail | null>;
}
