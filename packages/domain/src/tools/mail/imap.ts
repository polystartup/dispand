import { Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { ImapFlow } from "imapflow";
import type { Readable, Writable } from "node:stream";
import PostalMime from "postal-mime";
import { z } from "zod";
import { ToolError } from "../errors.ts";
import { type InProcessContext, type InProcessServer, nullIsAbsent, type ToolTarget } from "../mcp.ts";
import { IMAP_ENTRY, parseMailUrl, type Server as MailServerAddress } from "./address.ts";
import { checkedAddress, MAIL_DEADLINE_MS, mailReason, type MailServerOptions } from "./net.ts";
import { type Built, compose, sendSmtp } from "./smtp.ts";

export { checkedAddress, MAIL_DEADLINE_MS, mailReason, type MailServerOptions };

/** One connection per call, closed after it, within MAIL_DEADLINE_MS: what it may read. */
export const MAIL_BUDGET_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const PAGE_SIZE = 50;
/** All one call reads from the server, every answer together: past it the connection is closed and the call fails. */
export const MAIL_CALL_BYTES = 3 * MAIL_BUDGET_BYTES;
/** What a search reads of its messages before it stops and returns those it has, with a `next` for the rest. */
export const SEARCH_READ_BYTES = 4 * 1024 * 1024;
const SEARCH_BATCH = 10;

/** Runs `work` on one IMAP connection, signed in, then closes it. Any failure ends the call with a reason of Dispand's own. */
async function withImap<T>(
  server: MailServerAddress,
  target: ToolTarget,
  context: InProcessContext,
  options: MailServerOptions,
  work: (client: ImapFlow, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(MAIL_DEADLINE_MS)]);
  let client: ImapFlow | undefined;
  let tooMuch = false;
  const stop = () => client?.close();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const ip = await checkedAddress(server.host, options, target.publicOnly);
    if (signal.aborted) throw new ToolError("tools.fail.timeout", { host: server.host });
    client = new ImapFlow({
      host: ip,
      // The certificate is checked against the name (SNI too), while the socket goes to the checked IP.
      servername: server.host,
      port: options.ports?.[server.port] ?? server.port,
      // 993 is TLS from the start; 143 must upgrade by STARTTLS before the password is sent, or fails.
      secure: server.port === 993,
      ...(server.port === 143 ? { doSTARTTLS: true } : {}),
      auth: { user: target.headers.user ?? "", pass: target.headers.password ?? "" },
      tls: { minVersion: "TLSv1.2", rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: MAIL_DEADLINE_MS,
      greetingTimeout: MAIL_DEADLINE_MS,
      socketTimeout: MAIL_DEADLINE_MS,
      // What the parser holds of one answer, whatever the server claims: a message's budget, framing included.
      maxLiteralSize: MAIL_BUDGET_BYTES,
      maxResponseSize: 2 * MAIL_BUDGET_BYTES,
    });
    // Its errors also arrive as events: the call's own catch reports them.
    client.on("error", () => undefined);
    // Counted where the parser reads, after any decompression, whichever stream feeds it (plain, TLS after STARTTLS, inflate).
    let read = 0;
    const count = (chunk: Buffer) => {
      read += chunk.length;
      if (read <= MAIL_CALL_BYTES || tooMuch) return;
      tooMuch = true;
      client?.close();
    };
    (client as unknown as { streamer: Writable }).streamer
      .on("pipe", (from: Readable) => from.on("data", count))
      .on("unpipe", (from: Readable) => from.off("data", count));
    await client.connect();
    return await work(client, signal);
  } catch (error) {
    const reason = tooMuch
      ? new ToolError("tools.fail.mailTooMuch", { max: "48 MiB" })
      : signal.aborted && !(error instanceof ToolError)
        ? new ToolError("tools.fail.timeout", { host: server.host })
        : mailReason(error, server.host);
    context.fail(reason);
    throw reason;
  } finally {
    // Still within the deadline: a server holding back its answer to LOGOUT is closed with the rest.
    await client?.logout().catch(() => client?.close());
    signal.removeEventListener("abort", stop);
  }
}

/** Opens `folder` to read, or ends the call: a folder's absence is the reason, never the server's reply. */
async function openFolder(client: ImapFlow, folder: string) {
  try {
    return await client.mailboxOpen(folder, { readOnly: true });
  } catch {
    throw new ToolError("tools.fail.mailboxNotFound");
  }
}

/** `<UIDVALIDITY>:<UID>`: a message's id, which changes when the folder is rebuilt. */
const messageId = (uidValidity: bigint | number, uid: number) => `${uidValidity}:${uid}`;

function uidOf(id: unknown, uidValidity: bigint | number): number {
  const [validity, uid] = String(id).split(":");
  if (validity !== String(uidValidity) || !/^\d{1,10}$/.test(uid ?? "")) throw new ToolError("tools.fail.messageNotFound");
  return Number(uid);
}

type Envelope = { from?: { name?: string; address?: string }[]; to?: { name?: string; address?: string }[]; subject?: string };
const people = (list: Envelope["from"]) => (list ?? []).map((p) => (p.name ? `${p.name} <${p.address ?? ""}>` : (p.address ?? "")));

/** HTML without its script, style and head elements; an element left open runs to the end. */
function withoutBlocks(html: string): string {
  const open = /<(script|style|head)\b/gi;
  const close = /<\/(script|style|head)\b/gi;
  let text = "";
  let at = 0;
  for (let found = open.exec(html); found; found = open.exec(html)) {
    text += html.slice(at, found.index);
    const name = found[1]!.toLowerCase();
    close.lastIndex = open.lastIndex;
    let shut = close.exec(html);
    while (shut && shut[1]!.toLowerCase() !== name) shut = close.exec(html);
    const end = shut ? html.indexOf(">", close.lastIndex) : -1;
    at = end === -1 ? html.length : end + 1;
    open.lastIndex = at;
  }
  return text + html.slice(at);
}

/** Text without its tags, a line break for each that ends a line; a `<` that opens no tag is dropped. */
function withoutTags(html: string): string {
  let text = "";
  let at = 0;
  for (let open = html.indexOf("<"); open !== -1; open = html.indexOf("<", at)) {
    text += html.slice(at, open);
    let end = open + 1;
    while (end < html.length && html[end] !== "<" && html[end] !== ">") end++;
    if (html[end] === ">") {
      if (/^(br|\/p|\/div|\/li|\/tr|\/h\d)\b/i.test(html.slice(open + 1, end))) text += "\n";
      at = end + 1;
    } else at = open + 1;
  }
  return text + html.slice(at);
}

/** HTML as plain text, for an agent to read: tags dropped, blocks on lines of their own, the common entities decoded. */
export function htmlText(html: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  // Linear on any input: each step is one forward scan.
  return withoutTags(withoutBlocks(html))
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (all, name: string) => {
      if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? all;
      const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      // A code point out of Unicode's range is the replacement character, as browsers show it.
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    })
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const json = (value: Record<string, unknown>): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });

const FOLDER = { type: "string", description: "The folder, INBOX by default." };
const ID = { type: "string", description: "The message's id, as search_messages gives it." };
// `additionalProperties: false` on the writes alone: a read ignores a field it doesn't have, as nothing was approved.
export const TOOLS: Tool[] = [
  {
    name: "search_messages",
    description: `Search a folder's messages, newest first, ${PAGE_SIZE} a page. Give the page's \`next\` as \`cursor\` for the next one.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to find in the headers or the text." },
        folder: FOLDER,
        since: { type: "string", description: "Only messages received at or after this time (ISO 8601)." },
        cursor: { type: "string", description: "The `next` of the previous page." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_message",
    description: "Read one message: its headers, its text, and the list of its attachments.",
    inputSchema: { type: "object", properties: { id: ID, folder: FOLDER }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_attachment",
    description: `Read one attachment of a message, at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB, as a file.`,
    inputSchema: {
      type: "object",
      properties: { id: ID, folder: FOLDER, attachment: { type: "integer", minimum: 0, description: "Its index in get_message's list." } },
      required: ["id", "attachment"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_draft",
    description:
      "Save a draft in the mailbox's Drafts folder, for the person to review and send from their mail app. With `replyToMessageId`, a reply: to its sender and with its subject unless given.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        to: { type: "string", description: "Recipients, comma-separated." },
        cc: { type: "string", description: "Copy recipients, comma-separated." },
        subject: { type: "string" },
        body: { type: "string", description: "The text of the message." },
        replyToMessageId: { type: "string", description: "The id of the message it replies to, as search_messages gives it." },
        folder: { type: "string", description: "The folder of the message it replies to, INBOX by default." },
      },
      required: ["body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "send_message",
    description:
      "Send a message now through the mailbox's SMTP server, and keep a copy in Sent. With `replyToMessageId`, a reply in that message's thread: give its recipients and subject all the same.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        to: { type: "string", description: "Recipients, comma-separated." },
        cc: { type: "string", description: "Copy recipients, comma-separated." },
        subject: { type: "string" },
        body: { type: "string", description: "The text of the message." },
        replyToMessageId: { type: "string", description: "The id of the message it replies to, as search_messages gives it." },
        folder: { type: "string", description: "The folder of the message it replies to, INBOX by default." },
      },
      required: ["to", "subject", "body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
];

const SCHEMAS = new Map(TOOLS.map((tool) => [tool.name, nullIsAbsent(z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema) as z.ZodObject)]));

/** The arguments as the action takes them, or why it can't, naming each a write can't use: what a person approved is never dropped. */
function checked(name: string, given: Record<string, unknown>): { args: Record<string, unknown> } | { refused: string } {
  // An agent may give a page's `next`, a number as text, as a number.
  const { data, error } = SCHEMAS.get(name)!.safeParse(typeof given.cursor === "number" ? { ...given, cursor: String(given.cursor) } : given);
  // A write's `folder` without a reply is taken: it only says where the message replied to is, and nothing sent depends on it.
  return error ? { refused: z.prettifyError(error) } : { args: data };
}

const text = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);

/** One message's source, within the call's budget (its size as the server states it, and at most that much read). */
async function source(client: ImapFlow, uid: number): Promise<Buffer> {
  const sized = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
  if (!sized) throw new ToolError("tools.fail.messageNotFound");
  if ((sized.size ?? 0) > MAIL_BUDGET_BYTES) throw new ToolError("tools.fail.mailTooLarge", { max: "16 MiB" });
  const fetched = await client.fetchOne(String(uid), { uid: true, source: { maxLength: MAIL_BUDGET_BYTES } }, { uid: true });
  if (!fetched || !fetched.source) throw new ToolError("tools.fail.messageNotFound");
  return fetched.source;
}

async function search(client: ImapFlow, args: Record<string, unknown>) {
  const mailbox = await openFolder(client, text(args.folder, "INBOX"));
  const since = args.since === undefined ? undefined : new Date(text(args.since));
  if (since && Number.isNaN(since.getTime())) throw new ToolError("tools.fail.mailBadDate");
  const query = text(args.query).trim();
  // IMAP's SINCE is a day in the server's time zone: the day before is searched too, and the exact time kept below.
  const day = since && new Date(since.getTime() - 24 * 3600_000);
  const found = await client.search({ ...(day ? { since: day } : {}), ...(query ? { text: query } : {}) }, { uid: true });
  const below = args.cursor === undefined ? Infinity : Number(args.cursor);
  const uids = (found || [])
    .filter((uid) => uid < below)
    .sort((a, b) => b - a)
    .slice(0, PAGE_SIZE);
  // Newest first, a batch at a time, each asked message once whatever else the server sends. Past SEARCH_READ_BYTES the page
  // ends after its last whole batch, so `next` skips nothing; an asked message the server leaves out is gone (expunged).
  const messages: Record<string, unknown>[] = [];
  const start = client.stats().received;
  let done = 0;
  while (done < uids.length && (done === 0 || client.stats().received - start <= SEARCH_READ_BYTES)) {
    const batch = uids.slice(done, done + SEARCH_BATCH);
    const wanted = new Set(batch);
    const rows = new Map<number, Record<string, unknown> | null>();
    for await (const message of client.fetch(batch.join(","), { uid: true, envelope: true, internalDate: true, size: true, flags: true }, { uid: true })) {
      if (!wanted.has(message.uid) || rows.has(message.uid)) continue;
      const received = message.internalDate ? new Date(message.internalDate) : undefined;
      const envelope = (message.envelope ?? {}) as Envelope;
      rows.set(
        message.uid,
        since && received && received < since
          ? null
          : {
              id: messageId(mailbox.uidValidity, message.uid),
              from: people(envelope.from).join(", "),
              to: people(envelope.to).join(", "),
              subject: envelope.subject ?? "",
              date: received?.toISOString() ?? null,
              size: message.size ?? 0,
              seen: message.flags?.has("\\Seen") ?? false,
            },
      );
    }
    for (const uid of batch) {
      const row = rows.get(uid);
      if (row) messages.push(row);
    }
    done += batch.length;
  }
  const last = uids[done - 1];
  const more = done < uids.length || (found || []).some((uid) => uid < (uids.at(-1) ?? 0));
  // The cursor first: a result cut at its text limit still shows it.
  return json({
    ...(more && last !== undefined
      ? { next: String(last), note: "There are more: give `next` as `cursor` for the next page, or narrow the search with `query` or `since`." }
      : {}),
    messages,
  });
}

async function read(client: ImapFlow, args: Record<string, unknown>) {
  const mailbox = await openFolder(client, text(args.folder, "INBOX"));
  const uid = uidOf(args.id, mailbox.uidValidity);
  const parsed = await PostalMime.parse(await source(client, uid));
  const address = (a?: { name?: string; address?: string }) => (a ? (a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? "")) : "");
  return { mailbox, uid, parsed, address };
}

async function getMessage(client: ImapFlow, args: Record<string, unknown>) {
  const { parsed, address } = await read(client, args);
  return json({
    id: text(args.id),
    from: address(parsed.from),
    to: (parsed.to ?? []).map(address).join(", "),
    cc: (parsed.cc ?? []).map(address).join(", "),
    subject: parsed.subject ?? "",
    date: parsed.date ?? null,
    messageId: parsed.messageId ?? null,
    text: parsed.text ?? (parsed.html ? htmlText(parsed.html) : ""),
    attachments: parsed.attachments.map((a, index) => ({
      index,
      name: a.filename ?? `attachment-${index}`,
      type: a.mimeType,
      size: typeof a.content === "string" ? a.content.length : a.content.byteLength,
    })),
  });
}

async function getAttachment(client: ImapFlow, args: Record<string, unknown>): Promise<CallToolResult> {
  const { parsed } = await read(client, args);
  const attachment = parsed.attachments[Number(args.attachment)];
  if (!Number.isInteger(args.attachment) || !attachment) throw new ToolError("tools.fail.attachmentNotFound");
  const { content } = attachment;
  const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content instanceof ArrayBuffer ? new Uint8Array(content) : content);
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new ToolError("tools.fail.mailTooLarge", { max: "10 MiB" });
  const name = (attachment.filename ?? `attachment-${String(args.attachment)}`).replaceAll("/", "_");
  return {
    content: [
      { type: "text", text: JSON.stringify({ name, type: attachment.mimeType, size: bytes.byteLength }) },
      { type: "resource", resource: { uri: `attachment:///${encodeURIComponent(name)}`, mimeType: attachment.mimeType, blob: bytes.toString("base64") } },
    ],
  };
}

/** The folder for `use`: the one the server marks so, else a top-level one by `name`, made if missing as mail apps do. */
async function specialFolder(client: ImapFlow, use: "\\Drafts" | "\\Sent", name: "Drafts" | "Sent"): Promise<string> {
  const folders = await client.list();
  const found = folders.find((f) => f.specialUse === use) ?? folders.find((f) => f.path.toLowerCase() === name.toLowerCase());
  if (found) return found.path;
  await client.mailboxCreate(name);
  return name;
}

/** What an action may do besides IMAP: who the mail is from, and sending it within the call's deadline. */
type Mailbox = { from: string; signal: AbortSignal; send: (built: Built, signal: AbortSignal) => Promise<string[]>; savesSent: boolean };

/** A new message, or a reply in its thread (to its sender, with its subject, unless given), built within the budget. */
async function outgoing(client: ImapFlow, args: Record<string, unknown>, from: string) {
  const original = args.replyToMessageId === undefined ? undefined : (await read(client, { id: args.replyToMessageId, folder: args.folder })).parsed;
  // Without a Message-ID to name, the reply would go out as a message of its own, and say "sent".
  if (original && !original.messageId) throw new ToolError("tools.fail.mailNoMessageId");
  const subject = text(args.subject, original ? `Re: ${(original.subject ?? "").replace(/^re:\s*/i, "")}` : "");
  const to = text(args.to, original ? (original.replyTo?.[0] ?? original.from)?.address : "");
  const built = await compose({
    from,
    to,
    cc: text(args.cc),
    subject,
    text: text(args.body),
    ...(original?.messageId
      ? { inReplyTo: original.messageId, references: [...(original.references ?? "").split(/\s+/).filter(Boolean), original.messageId] }
      : {}),
  });
  if (built.raw.byteLength > MAIL_BUDGET_BYTES) throw new ToolError("tools.fail.mailTooLarge", { max: "16 MiB" });
  return { built, to, subject };
}

async function createDraft(client: ImapFlow, args: Record<string, unknown>, box: Mailbox): Promise<CallToolResult> {
  const { built, to, subject } = await outgoing(client, args, box.from);
  const folder = await specialFolder(client, "\\Drafts", "Drafts");
  await client.append(folder, built.raw, ["\\Draft", "\\Seen"]);
  return json({ folder, to, subject });
}

async function sendMessage(client: ImapFlow, args: Record<string, unknown>, box: Mailbox): Promise<CallToolResult> {
  // Nothing taken from the original: the question before sending shows every recipient and the subject.
  const { built, to, subject } = await outgoing(client, { ...args, to: text(args.to), subject: text(args.subject) }, box.from);
  if (built.envelope.to.length === 0) throw new ToolError("tools.fail.mailNoRecipient");
  const rejected = await box.send(built, box.signal);
  // Sent: a copy where the mail app shows it, unless the provider keeps one itself. Once sent, a
  // copy that fails is said, never a failure an agent would retry by sending again.
  const copied =
    box.savesSent ||
    (await specialFolder(client, "\\Sent", "Sent")
      .then((folder) => client.append(folder, built.raw, ["\\Seen"]))
      .then(
        () => true,
        () => false,
      ));
  return json({ sent: true, to, subject, ...(rejected.length ? { rejected } : {}), ...(copied ? {} : { sentCopy: false }) });
}

type Action = (client: ImapFlow, args: Record<string, unknown>, box: Mailbox) => Promise<CallToolResult>;
const ACTIONS: Record<string, Action> = {
  search_messages: search,
  get_message: getMessage,
  get_attachment: getAttachment,
  create_draft: createDraft,
  send_message: sendMessage,
};

/**
 * The MCP server of an IMAP mailbox, run by Dispand for the catalog's `imap` entry at a reserved
 * address (`mail+imap://…`). Its user and app password are the tool's sealed settings. Listing its
 * actions signs in once, so a refused password shows when the tool is connected.
 */
export function imapServer(options: MailServerOptions): InProcessServer {
  return {
    catalogId: IMAP_ENTRY,
    serves: (url) => parseMailUrl(url) !== null,
    // The address and the user are in every From and To: only the password is redacted.
    publicHeaders: ["address", "user"],
    open(target, context) {
      const address = parseMailUrl(target.url)!;
      // An install that sends no mail lists no send_message, and refuses it like any unlisted action.
      const listed = options.smtp === false ? TOOLS.filter((tool) => tool.name !== "send_message") : TOOLS;
      const server = new Server({ name: "dispand-imap", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/list", async () => {
        await withImap(address.imap, target, context, options, async () => undefined);
        return { tools: listed };
      });
      server.setRequestHandler("tools/call", async (request) => {
        const { name } = request.params;
        const action = Object.hasOwn(ACTIONS, name) && listed.some((tool) => tool.name === name) ? ACTIONS[name] : undefined;
        if (!action) return { content: [{ type: "text", text: `No action ${name}.` }], isError: true };
        const call = checked(name, request.params.arguments ?? {});
        if ("refused" in call) return { content: [{ type: "text", text: call.refused }], isError: true };
        return withImap(address.imap, target, context, options, (client, signal) =>
          action(client, call.args, {
            from: target.headers.address ?? target.headers.user ?? "",
            signal,
            send: (built: Built, deadline: AbortSignal) => sendSmtp(address.smtp, target, options, deadline, built),
            // Gmail keeps what its SMTP server sends in Sent itself.
            savesSent: address.smtp.host === "smtp.gmail.com",
          }),
        );
      });
      return server;
    },
  };
}
