import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import PostalMime from "postal-mime";
import { ToolError } from "../errors.ts";
import type { InProcessContext, InProcessServer, ToolTarget } from "../mcp.ts";
import { IMAP_ENTRY, parseMailUrl, type Server as MailServerAddress } from "./address.ts";

/** One connection per call, closed after it: its deadline, and what it may read. */
export const MAIL_DEADLINE_MS = 30_000;
export const MAIL_BUDGET_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const PAGE_SIZE = 50;

export type MailServerOptions = {
  /** The addresses a connection must never reach: `ownAddresses()` in production. */
  blocked: BlockList;
  /** Tests: the addresses a name resolves to (default: the system's resolver). */
  lookup?: (host: string) => Promise<string[]>;
  /** Tests: the port a reserved one is reached at, on the throwaway server. */
  ports?: Partial<Record<number, number>>;
  /** Tests: a certificate authority to trust besides the system's (operators use `NODE_EXTRA_CA_CERTS`). */
  ca?: string;
};

const systemLookup = async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address);
const blockedIp = (blocked: BlockList, ip: string) => blocked.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/**
 * The host's address to connect to: resolved once, every address it has checked against `blocked`
 * (a name that also resolves to one of Dispand's own addresses is refused whole), and the socket
 * then connects to the checked IP, so a second answer can't send it elsewhere.
 */
export async function checkedAddress(host: string, options: Pick<MailServerOptions, "blocked" | "lookup">): Promise<string> {
  let addresses: string[];
  try {
    addresses = await (options.lookup ?? systemLookup)(host);
  } catch {
    throw new ToolError("tools.fail.unreachable", { host });
  }
  if (addresses.length === 0) throw new ToolError("tools.fail.unreachable", { host });
  if (addresses.some((ip) => blockedIp(options.blocked, ip))) throw new ToolError("tools.fail.ownAddress", { host });
  return addresses[0]!;
}

/** A failure as Dispand says it: never the server's own words (a banner, a NO or BAD reply). */
export function mailReason(error: unknown, host: string): ToolError {
  if (error instanceof ToolError) return error;
  const e = (error ?? {}) as { authenticationFailed?: boolean; tlsFailed?: boolean; code?: string; cause?: unknown };
  if (e.authenticationFailed) return new ToolError("tools.fail.mailSignIn", { host });
  if (e.tlsFailed) return new ToolError("tools.fail.mailNoTls", { host });
  const code = String(e.code ?? (e.cause as { code?: string } | undefined)?.code ?? "");
  if (/CERT|SELF_SIGNED|SIGNATURE|ALTNAME|ISSUER/.test(code)) return new ToolError("tools.fail.mailCertificate", { host });
  if (/TIMEOUT|ETIMEDOUT/.test(code)) return new ToolError("tools.fail.timeout", { host });
  return new ToolError("tools.fail.unreachable", { host });
}

/** Runs `work` on one IMAP connection, signed in, then closes it. Any failure ends the call with a reason of Dispand's own. */
async function withImap<T>(
  server: MailServerAddress,
  target: ToolTarget,
  context: InProcessContext,
  options: MailServerOptions,
  work: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(MAIL_DEADLINE_MS)]);
  let client: ImapFlow | undefined;
  const stop = () => client?.close();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const ip = await checkedAddress(server.host, options);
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
    await client.connect();
    return await work(client);
  } catch (error) {
    const reason =
      signal.aborted && !(error instanceof ToolError) ? new ToolError("tools.fail.timeout", { host: server.host }) : mailReason(error, server.host);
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
const TOOLS: Tool[] = [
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
];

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
  const messages: Record<string, unknown>[] = [];
  if (uids.length > 0) {
    for await (const message of client.fetch(uids.join(","), { uid: true, envelope: true, internalDate: true, size: true, flags: true }, { uid: true })) {
      const received = message.internalDate ? new Date(message.internalDate) : undefined;
      if (since && received && received < since) continue;
      const envelope = (message.envelope ?? {}) as Envelope;
      messages.push({
        id: messageId(mailbox.uidValidity, message.uid),
        from: people(envelope.from).join(", "),
        to: people(envelope.to).join(", "),
        subject: envelope.subject ?? "",
        date: received?.toISOString() ?? null,
        size: message.size ?? 0,
        seen: message.flags?.has("\\Seen") ?? false,
      });
    }
  }
  messages.sort((a, b) => Number(String(b.id).split(":")[1]) - Number(String(a.id).split(":")[1]));
  const more = (found || []).some((uid) => uid < (uids.at(-1) ?? 0));
  return json({ messages, ...(uids.length === PAGE_SIZE && more ? { next: String(uids.at(-1)) } : {}) });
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

/** The folder drafts go to: the one the server marks `\Drafts`, else a top-level Drafts, made if missing as mail apps do. */
async function draftsFolder(client: ImapFlow): Promise<string> {
  const folders = await client.list();
  const found = folders.find((f) => f.specialUse === "\\Drafts") ?? folders.find((f) => /^drafts$/i.test(f.path));
  if (found) return found.path;
  await client.mailboxCreate("Drafts");
  return "Drafts";
}

/** A message built as nodemailer would send it, without sending it. */
async function compose(message: Parameters<ReturnType<typeof createTransport>["sendMail"]>[0]): Promise<Buffer> {
  const built = await createTransport({ streamTransport: true, buffer: true }).sendMail(message); // NOSONAR: builds the message in memory, connects to nothing
  return built.message as Buffer;
}

async function createDraft(client: ImapFlow, args: Record<string, unknown>, from: string): Promise<CallToolResult> {
  const original = args.replyToMessageId === undefined ? undefined : (await read(client, { id: args.replyToMessageId, folder: args.folder })).parsed;
  const subject = text(args.subject, original ? `Re: ${(original.subject ?? "").replace(/^re:\s*/i, "")}` : "");
  const to = text(args.to, original ? (original.replyTo?.[0] ?? original.from)?.address : "");
  const raw = await compose({
    from,
    to,
    cc: text(args.cc),
    subject,
    text: text(args.body),
    ...(original?.messageId
      ? { inReplyTo: original.messageId, references: [...(original.references ?? "").split(/\s+/).filter(Boolean), original.messageId] }
      : {}),
  });
  if (raw.byteLength > MAIL_BUDGET_BYTES) throw new ToolError("tools.fail.mailTooLarge", { max: "16 MiB" });
  const folder = await draftsFolder(client);
  const saved = await client.append(folder, raw, ["\\Draft", "\\Seen"]).catch(() => {
    throw new ToolError("tools.fail.mailboxNotFound");
  });
  return json({ ...(saved && saved.uid ? { id: messageId(saved.uidValidity ?? 0, saved.uid) } : {}), folder, to, subject });
}

type Action = (client: ImapFlow, args: Record<string, unknown>, from: string) => Promise<CallToolResult>;
const ACTIONS: Record<string, Action> = {
  search_messages: search,
  get_message: getMessage,
  get_attachment: getAttachment,
  create_draft: createDraft,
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
      const server = new Server({ name: "dispand-imap", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/list", async () => {
        await withImap(address.imap, target, context, options, async () => undefined);
        return { tools: TOOLS };
      });
      server.setRequestHandler("tools/call", async (request) => {
        const { name } = request.params;
        const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
        if (!action) return { content: [{ type: "text", text: `No action ${name}.` }], isError: true };
        return withImap(address.imap, target, context, options, (client) =>
          action(client, request.params.arguments ?? {}, target.headers.address ?? target.headers.user ?? ""),
        );
      });
      return server;
    },
  };
}
