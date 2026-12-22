import type { DraftContent } from "./model.ts";
import { type Mailbox, MailboxError, type SentMail } from "./provider.ts";

// A Gmail mailbox through Gmail's REST API (`users.drafts`), with the access token of the workspace's "Gmail" tool
// (`gmail.readonly`, `gmail.compose`). Google's hosted Gmail MCP server can't serve deliverables: its `update_draft`
// merges fields and drops attachments, and its `send_message` with a `draftId` sends the draft as it is when the call
// lands, so an edit made after the person confirmed would leave. The REST API replaces a draft whole and sends the
// content given in the request (`drafts.send`), and a draft's message id changes at every replacement: the revision.

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
/** A call that hasn't answered by then is given up: a write's outcome is then unknown. */
const TIMEOUT_MS = 30_000;

type Part = {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
};
type GmailMessage = { id: string; threadId?: string; internalDate?: string; payload?: Part };

const header = (part: Part | undefined, name: string) => part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

/** An address list as Gmail gives a header: split on the commas outside quotes and angle brackets. */
export function addresses(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let angle = 0;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "<" && !quoted) angle++;
    else if (ch === ">" && !quoted) angle = Math.max(0, angle - 1);
    if (ch === "," && !quoted && angle === 0) {
      out.push(current);
      current = "";
    } else current += ch;
  }
  out.push(current);
  return joinNameless(out.map((a) => a.trim()).filter(Boolean));
}

/** A name with a comma, decoded from an encoded word, has no quotes left: a piece with no address joins the next. */
function joinNameless(pieces: string[]): string[] {
  const merged: string[] = [];
  let pending = "";
  for (const piece of pieces) {
    if (!piece.includes("@")) pending = pending ? `${pending}, ${piece}` : piece;
    else {
      merged.push(pending ? `${pending}, ${piece}` : piece);
      pending = "";
    }
  }
  if (pending) merged.push(pending);
  return merged;
}

const decode = (data: string | undefined) => (data ? Buffer.from(data, "base64url").toString("utf8") : "");

/** A draft's message as Dispand reads it: the first plain-text body, whether it has formatting, its attachments by name. */
export function contentOf(message: GmailMessage): DraftContent {
  const root = message.payload;
  let text: string | undefined;
  let html = false;
  const attachments: DraftContent["attachments"] = [];
  const walk = (part: Part) => {
    if (part.filename) attachments.push({ name: part.filename, size: part.body?.size ?? 0 });
    else if (part.mimeType === "text/plain" && text === undefined) text = decode(part.body?.data);
    else if (part.mimeType === "text/html") html = true;
    for (const child of part.parts ?? []) walk(child);
  };
  if (root) walk(root);
  const inReplyTo = header(root, "In-Reply-To");
  return {
    to: addresses(header(root, "To")),
    cc: addresses(header(root, "Cc")),
    bcc: addresses(header(root, "Bcc")),
    subject: header(root, "Subject") ?? "",
    body: (text ?? "").replace(/\r\n/g, "\n"),
    html,
    attachments,
    ...(inReplyTo ? { reply: { inReplyTo, references: header(root, "References") ?? inReplyTo } } : {}),
  };
}

/** A header's value with no line break in it (header injection), in RFC 2047 words when it isn't plain ASCII. */
function headerValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat, "utf8").toString("base64")}?=`;
}

/**
 * An address list as a header: each display name that isn't plain ASCII in its own RFC 2047 word, the address itself
 * and the commas kept as they are, which an encoded word may not stand for. Hand-written: a MIME composer library
 * would replace these few lines for a fixed plain-text message.
 */
function addressesValue(list: string[]): string {
  return list
    .map((each) => {
      const flat = each.replace(/[\r\n]+/g, " ").trim();
      const open = flat.lastIndexOf("<");
      if (open < 0 || !flat.endsWith(">") || /^[\x20-\x7e]*$/.test(flat)) return flat;
      const name = flat
        .slice(0, open)
        .trim()
        .replace(/^"(.*)"$/, "$1");
      return `${headerValue(name)} ${flat.slice(open)}`;
    })
    .join(", ");
}

/** A plain-text message of `content`, base64url as Gmail takes it raw. */
export function rawOf(content: DraftContent, mark?: string): string {
  const lines = [
    ...(content.to.length ? [`To: ${addressesValue(content.to)}`] : []),
    ...(content.cc.length ? [`Cc: ${addressesValue(content.cc)}`] : []),
    ...(content.bcc.length ? [`Bcc: ${addressesValue(content.bcc)}`] : []),
    `Subject: ${headerValue(content.subject)}`,
    ...(mark ? [`Message-ID: ${headerValue(mark)}`] : []),
    ...(content.reply ? [`In-Reply-To: ${headerValue(content.reply.inReplyTo)}`, `References: ${headerValue(content.reply.references)}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(content.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{76}/g, "$&\r\n"),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

/** What a failed answer means: never the server's words, only a kind. */
function failure(status: number, write: boolean): MailboxError {
  if (status === 401 || status === 403) return new MailboxError("signIn");
  if (status === 404) return write ? new MailboxError("refused", "gone") : new MailboxError("unreachable");
  if (status === 429) return new MailboxError("refused", "quota");
  if (status === 413) return new MailboxError("refused", "tooLarge");
  if (status >= 400 && status < 500) return new MailboxError("refused", "invalid");
  // A server error on a write may have landed: only the mailbox can tell.
  return write ? new MailboxError("unknown") : new MailboxError("unreachable");
}

/**
 * The Gmail mailbox `token` opens. `token` gives the tool's access token at the call, `fresh`: refreshed first (after
 * Gmail refused the one it had); `fetcher` is the server's guarded fetch (tests: a fake Gmail).
 */
export function gmailMailbox(token: (fresh: boolean) => Promise<string>, fetcher: typeof fetch = fetch): Mailbox {
  /** A call: null for a read's 404 (the draft is gone). */
  async function api<T>(method: string, path: string, body?: unknown): Promise<T | null> {
    const write = method !== "GET";
    let answer: Response | undefined;
    // A token Gmail refuses (expired) is refreshed once: a 401 means nothing was done, so the write is safe to repeat.
    for (const fresh of [false, true]) {
      try {
        answer = await fetcher(`${API}${path}`, {
          method,
          headers: { authorization: `Bearer ${await token(fresh)}`, ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        if (error instanceof MailboxError) throw error;
        // No answer: a write may have landed.
        throw new MailboxError(write ? "unknown" : "unreachable");
      }
      if (answer.status !== 401) break;
    }
    answer = answer!;
    if (answer.status === 404 && !write) return null;
    if (!answer.ok) throw failure(answer.status, write);
    return (await answer.json().catch(() => {
      // An answer we can't read: a write landed or not, we can't tell.
      throw new MailboxError(write ? "unknown" : "unreachable");
    })) as T;
  }
  const sentOf = (message: GmailMessage): SentMail => ({
    messageId: message.id,
    at: message.internalDate ? new Date(Number(message.internalDate)) : new Date(),
  });

  return {
    async account() {
      const profile = await api<{ emailAddress: string }>("GET", "/profile");
      if (!profile) throw new MailboxError("unreachable");
      return profile.emailAddress;
    },
    async read(draftId) {
      const draft = await api<{ id: string; message: GmailMessage }>("GET", `/drafts/${encodeURIComponent(draftId)}?format=full`);
      if (!draft) return null;
      // A large body comes as an attachment id, not inline: read as empty, a save would replace it with nothing.
      const stored: Part[] = [];
      const walk = (part: Part) => {
        if (!part.filename && part.mimeType?.startsWith("text/") && part.body?.attachmentId && !part.body.data) stored.push(part);
        for (const child of part.parts ?? []) walk(child);
      };
      if (draft.message.payload) walk(draft.message.payload);
      for (const part of stored) {
        const body = await api<{ data?: string }>(
          "GET",
          `/messages/${encodeURIComponent(draft.message.id)}/attachments/${encodeURIComponent(part.body!.attachmentId!)}`,
        );
        if (body?.data === undefined) throw new MailboxError("unreachable");
        part.body = { ...part.body, data: body.data };
      }
      return { revision: draft.message.id, content: contentOf(draft.message) };
    },
    async create(content, threadId) {
      let reply = content.reply;
      if (threadId && !reply) {
        // A reply goes under the thread's last message, as the mail app would thread it.
        const thread = await api<{ messages?: GmailMessage[] }>(
          "GET",
          `/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
        );
        const last = thread?.messages?.at(-1)?.payload;
        const id = header(last, "Message-ID");
        if (id) reply = { inReplyTo: id, references: [header(last, "References"), id].filter(Boolean).join(" ") };
      }
      const made = { ...content, ...(reply ? { reply } : {}) };
      const draft = await api<{ id: string; message: GmailMessage }>("POST", "/drafts", { message: { raw: rawOf(made), ...(threadId ? { threadId } : {}) } });
      return { draftId: draft!.id, revision: draft!.message.id, content: made };
    },
    async update(draftId, content, threadId) {
      const draft = await api<{ id: string; message: GmailMessage }>("PUT", `/drafts/${encodeURIComponent(draftId)}`, {
        id: draftId,
        message: { raw: rawOf(content), ...(threadId ? { threadId } : {}) },
      });
      return { revision: draft!.message.id };
    },
    async send(draftId, content, threadId, mark) {
      // The content goes in the request: Gmail sends it, not what the draft holds at that instant.
      const message = await api<GmailMessage>("POST", "/drafts/send", {
        id: draftId,
        message: { raw: rawOf(content, mark), ...(threadId ? { threadId } : {}) },
      });
      return sentOf(message!);
    },
    async findSent(mark) {
      const found = await api<{ messages?: { id: string }[] }>("GET", `/messages?includeSpamTrash=true&q=${encodeURIComponent(`rfc822msgid:${mark}`)}`);
      const id = found?.messages?.[0]?.id;
      if (!id) return null;
      const message = await api<GmailMessage>("GET", `/messages/${encodeURIComponent(id)}?format=minimal`);
      return message ? sentOf(message) : null;
    },
    // shortcut: Gmail can't tell which sent message a draft became once it is gone; a draft gone is then shown as gone,
    // with the advice to check Sent mail before recreating it. Search by the draft's Message-ID once a real try shows it survives the send.
    async sentFromDraft() {
      return null;
    },
  };
}
