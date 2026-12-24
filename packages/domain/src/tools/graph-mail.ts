import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type InProcessServer, nullIsAbsent } from "./mcp.ts";
import { GRAPH_URL } from "./oauth-provider.ts";
import { type Address, everyone, graphServer, Refusal, result, run, segment, who } from "./graph.ts";

/** The catalog's Microsoft mail tool, served in process over Microsoft Graph (`graph.ts`). */

export const PAGE_SIZE = 50;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const SUMMARY = "id,conversationId,subject,from,toRecipients,receivedDateTime,bodyPreview,hasAttachments,isRead";
const MESSAGE = `${SUMMARY},internetMessageId,ccRecipients,body`;

type GraphMessage = {
  id: string;
  conversationId?: string;
  internetMessageId?: string;
  subject?: string;
  from?: Address;
  toRecipients?: Address[];
  ccRecipients?: Address[];
  receivedDateTime?: string;
  bodyPreview?: string;
  body?: { content?: string };
  hasAttachments?: boolean;
  isRead?: boolean;
};

const summary = (m: GraphMessage) => ({
  id: m.id,
  conversationId: m.conversationId,
  subject: m.subject ?? "",
  from: who(m.from),
  to: everyone(m.toRecipients),
  receivedAt: m.receivedDateTime,
  preview: m.bodyPreview ?? "",
  hasAttachments: m.hasAttachments === true,
  isRead: m.isRead === true,
});

export function graphMailServer(): InProcessServer {
  return graphServer("microsoft-mail", "mailbox", (server, { graph, json }) => {
    server.registerTool(
      "search_messages",
      {
        description: `Search the mailbox, newest first, ${PAGE_SIZE} a page: a query searches every folder unless one is given; without a query, lists a folder (the inbox by default). \`since\` keeps messages received at or after that time. Pass \`next\` back as \`pageToken\` for the next page.`,
        inputSchema: nullIsAbsent(
          z.object({
            query: z.string().max(500).optional().describe("Words to search for (subject, body, people)"),
            folder: z.string().max(200).optional().describe("A folder: inbox (default), sentitems, drafts, archive, or a folder id"),
            since: z.iso.datetime({ offset: true }).optional().describe("ISO time: only messages received at or after it"),
            pageToken: z.string().max(4000).optional().describe("The `next` of the previous page"),
          }),
        ),
        annotations: { readOnlyHint: true },
      },
      run(async ({ query, folder, since, pageToken }) => {
        let url = pageToken;
        if (!url) {
          const params = new URLSearchParams({ $top: String(PAGE_SIZE), $select: SUMMARY });
          // Graph takes no `$orderby` or `$filter` with `$search`: its results come newest first, and `since` is applied below.
          if (query) params.set("$search", `"${query.replaceAll('"', " ")}"`);
          else {
            params.set("$orderby", "receivedDateTime desc");
            if (since) params.set("$filter", `receivedDateTime ge ${new Date(since).toISOString()}`);
          }
          // A query without a folder searches the whole mailbox; a listing without one is the inbox.
          const where = folder === undefined && query ? "" : `/mailFolders/${segment(folder ?? "inbox")}`;
          url = `${GRAPH_URL}${where}/messages?${params.toString()}`;
        }
        const page = await json<{ value?: GraphMessage[]; "@odata.nextLink"?: string }>(url);
        const from = since ? Date.parse(since) : undefined;
        const messages = (page.value ?? []).filter((m) => from === undefined || Date.parse(m.receivedDateTime ?? "") >= from).map(summary);
        const next = page["@odata.nextLink"];
        return result({ messages, ...(next ? { next } : {}) });
      }),
    );
    server.registerTool(
      "get_message",
      {
        description: "One message: its headers, its body as text, and its attachments (name, type, size).",
        inputSchema: z.object({ id: z.string().min(1).max(500) }),
        annotations: { readOnlyHint: true },
      },
      run(async ({ id }) => {
        const base = `${GRAPH_URL}/messages/${segment(id)}`;
        const [message, attachments] = await Promise.all([
          // Graph turns an HTML body into text when asked.
          json<GraphMessage>(`${base}?$select=${MESSAGE}`, { headers: { prefer: 'outlook.body-content-type="text"' } }),
          json<{ value?: { id: string; name?: string; contentType?: string; size?: number; isInline?: boolean }[] }>(
            `${base}/attachments?$select=id,name,contentType,size,isInline`,
          ),
        ]);
        return result({
          ...summary(message),
          internetMessageId: message.internetMessageId,
          cc: everyone(message.ccRecipients),
          body: message.body?.content ?? "",
          attachments: (attachments.value ?? []).map((a) => ({
            id: a.id,
            name: a.name ?? "",
            type: a.contentType ?? "",
            size: a.size ?? 0,
            inline: a.isInline === true,
          })),
        });
      }),
    );
    server.registerTool(
      "get_attachment",
      {
        description: `One attachment of a message, as a file; at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB.`,
        inputSchema: z.object({ messageId: z.string().min(1).max(500), attachmentId: z.string().min(1).max(500) }),
        annotations: { readOnlyHint: true },
      },
      run(async ({ messageId, attachmentId }) => {
        const base = `${GRAPH_URL}/messages/${segment(messageId)}/attachments/${segment(attachmentId)}`;
        const about = await json<{ "@odata.type"?: string; name?: string; contentType?: string; size?: number }>(`${base}?$select=id,name,contentType,size`);
        if (about["@odata.type"] !== "#microsoft.graph.fileAttachment") throw new Refusal("That attachment isn't a file (an attached message or a link).");
        if ((about.size ?? 0) > MAX_ATTACHMENT_BYTES) throw new Refusal(`That attachment is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB.`);
        const bytes = Buffer.from(await (await graph(`${base}/$value`)).arrayBuffer());
        if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Refusal(`That attachment is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB.`);
        const name = (about.name ?? "").replaceAll("/", "_") || "attachment";
        return {
          content: [
            {
              type: "resource" as const,
              resource: {
                uri: `attachment:///${encodeURIComponent(name)}`,
                mimeType: about.contentType ?? "application/octet-stream",
                blob: bytes.toString("base64"),
              },
            },
          ],
        };
      }),
    );
    writeActions(server, (path, body) =>
      graph(`${GRAPH_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    );
  });
}

const Recipients = z.array(z.email()).min(1).max(100);
const ReplyTo = z.string().min(1).max(500);
/** A draft: new, or a reply in the conversation of `replyToMessageId` (Gmail's name for it), which the person reviews in their mail app. */
const Draft = z.strictObject({
  to: Recipients.optional().describe("Addresses; required for a new draft. For a reply, they replace the people it would go to"),
  cc: Recipients.optional(),
  subject: z.string().max(1000).optional().describe("For a new draft only: a reply keeps the original's"),
  body: z.string().max(1_000_000).describe("The text of the message"),
  replyToMessageId: ReplyTo.optional().describe("The message this answers: the draft joins its conversation, above its quoted text"),
});
type Draft = z.infer<typeof Draft>;
/** A message sent now: every address, the subject and the whole text are given, so the person approving sees exactly what goes out. */
const Send = Draft.extend({
  to: Recipients.describe("Addresses it goes to, a reply's included"),
  subject: z.string().max(1000).describe("A reply's included"),
  replyToMessageId: ReplyTo.optional().describe("The message this answers: it joins its conversation, without quoting it"),
});

const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { address } }));
const people = (m: Draft) => ({ ...(m.to ? { toRecipients: recipients(m.to) } : {}), ...(m.cc ? { ccRecipients: recipients(m.cc) } : {}) });
/** The whole message, as Graph takes it. */
function messageOf(m: Draft) {
  if (!m.to) throw new Refusal("Give at least one address in `to`.");
  return { ...(m.subject !== undefined ? { subject: m.subject } : {}), ...people(m), body: { contentType: "Text", content: m.body } };
}

/**
 * Drafts and sending. A draft waits in the mailbox's Drafts for the person. Sending carries the whole
 * message in one request, a reply's included (its addresses replace those Graph would pick from the
 * original, such as its Reply-To, and its text replaces the quoted one): what a person approves is what goes out.
 * Graph keeps a copy in Sent Items. The catalog makes sending ask by default.
 */
function writeActions(server: McpServer, post: (path: string, body: unknown) => Promise<Response>) {
  const created = async (path: string, body: unknown) => ((await (await post(path, body)).json()) as { id?: string }).id;
  server.registerTool(
    "create_draft",
    {
      description: "Saves a draft in the mailbox's Drafts folder, new or as a reply, for the person to review and send from their mail app.",
      inputSchema: nullIsAbsent(Draft),
    },
    run(async (m: Draft) => {
      if (m.replyToMessageId && m.subject) throw new Refusal("A draft reply keeps the original's subject: leave `subject` out.");
      const id = m.replyToMessageId
        ? await created(`/messages/${segment(m.replyToMessageId)}/createReply`, { comment: m.body, ...(m.to || m.cc ? { message: people(m) } : {}) })
        : await created("/messages", messageOf(m));
      return result({ id, draft: true });
    }, "Microsoft didn't confirm: the draft may have been saved. Check Drafts before saving it again."),
  );
  server.registerTool(
    "send_message",
    { description: "Sends a message now, new or as a reply, to exactly the addresses given, and keeps a copy in Sent Items.", inputSchema: nullIsAbsent(Send) },
    run(async (m: z.infer<typeof Send>) => {
      // One request, the whole message in it: no draft another app could change before it goes.
      if (m.replyToMessageId) await post(`/messages/${segment(m.replyToMessageId)}/reply`, { message: messageOf(m) });
      else await post("/sendMail", { message: messageOf(m), saveToSentItems: true });
      return result({ sent: true });
    }, "Microsoft didn't confirm: the message may have been sent. Check Sent Items before sending it again."),
  );
}
