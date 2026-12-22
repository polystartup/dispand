import { expect, test } from "vitest";
import { addresses, contentOf, gmailMailbox, rawOf } from "./gmail.ts";
import { MailboxError } from "./provider.ts";
import type { DraftContent } from "./model.ts";

const content: DraftContent = {
  to: ['"Doe, Jane" <jane@example.com>', "bob@example.com"],
  cc: [],
  bcc: ["audit@example.com"],
  subject: "Re: Facture n°114",
  body: "Bonjour,\nvoici la facture.",
  html: false,
  attachments: [],
  reply: { inReplyTo: "<a@mail>", references: "<z@mail> <a@mail>" },
};

/** The message Gmail would give back for a raw message of ours: its headers, decoded, and its one text part. */
function parsed(raw: string, id = "m1") {
  const text = Buffer.from(raw, "base64url").toString("utf8");
  const [head, body] = text.split("\r\n\r\n");
  const headers = head!.split("\r\n").map((line) => {
    const [name, ...rest] = line.split(": ");
    const value = rest.join(": ").replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b64: string) => Buffer.from(b64, "base64").toString("utf8"));
    return { name: name!, value };
  });
  return {
    id,
    payload: {
      mimeType: "text/plain",
      headers,
      body: { data: Buffer.from(Buffer.from(body!.replace(/\r\n/g, ""), "base64").toString("utf8").replace(/\r\n/g, "\n")).toString("base64url") },
    },
  };
}

test("a draft written and read back is the same content, threading headers included; no header takes a line break", () => {
  expect(contentOf(parsed(rawOf(content)))).toEqual(content);
  expect(addresses('"Doe, Jane" <jane@example.com>, bob@example.com')).toEqual(['"Doe, Jane" <jane@example.com>', "bob@example.com"]);
  const injected = Buffer.from(rawOf({ ...content, subject: "Hi\r\nBcc: evil@example.com" }), "base64url").toString("utf8");
  expect(injected.split("\r\n\r\n")[0]).not.toMatch(/\r\nBcc: evil/);
  // A formatted draft, or one with attachments, reads as such: it is read-only in Dispand.
  const formatted = contentOf({
    id: "m2",
    payload: {
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/plain", body: { data: Buffer.from("Hi").toString("base64url") } },
            { mimeType: "text/html", body: {} },
          ],
        },
        { mimeType: "application/pdf", filename: "invoice.pdf", body: { size: 1234 } },
      ],
    },
  });
  expect(formatted).toMatchObject({ body: "Hi", html: true, attachments: [{ name: "invoice.pdf", size: 1234 }] });
});

test("the send carries the confirmed content and its mark; a lost answer to a write is unknown, to a read unreachable", async () => {
  const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
  let next: (() => Response | Promise<Response>) | undefined;
  const fakeGmail = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
    });
    if (next) {
      const answer = next;
      next = undefined;
      return answer();
    }
    if (String(url).endsWith("/drafts/send")) return Response.json({ id: "sent1", internalDate: "1767000000000" });
    if (String(url).includes("/drafts/gone")) return new Response("not found", { status: 404 });
    return Response.json({ id: "d1", message: parsed(rawOf(content), "m9") });
  }) as typeof fetch;
  const tokens: boolean[] = [];
  const gmail = gmailMailbox(async (fresh) => (tokens.push(fresh), "TOKEN"), fakeGmail);

  const sent = await gmail.send("d1", content, "t1", "<mark@example.com>");
  expect(sent).toEqual({ messageId: "sent1", at: new Date(1767000000000) });
  const request = calls.at(-1)!;
  expect(request).toMatchObject({ method: "POST", auth: "Bearer TOKEN", body: { id: "d1", message: { threadId: "t1" } } });
  const raw = Buffer.from((request.body as { message: { raw: string } }).message.raw, "base64url").toString("utf8");
  expect(raw).toContain("Message-ID: <mark@example.com>");
  expect(contentOf(parsed((request.body as { message: { raw: string } }).message.raw))).toEqual(content);

  expect(await gmail.read("gone")).toBeNull();
  expect(await gmail.read("d1")).toEqual({ revision: "m9", content });

  next = () => Promise.reject(new TypeError("socket hang up"));
  await expect(gmail.update("d1", content, null)).rejects.toEqual(new MailboxError("unknown"));
  next = () => Promise.reject(new TypeError("socket hang up"));
  await expect(gmail.read("d1")).rejects.toEqual(new MailboxError("unreachable"));
  next = () => new Response("", { status: 503 });
  await expect(gmail.send("d1", content, null, "<m@x>")).rejects.toEqual(new MailboxError("unknown"));
  // A token Gmail refuses is refreshed once; refused again, the tool needs signing in again.
  tokens.length = 0;
  let refusals = 0;
  const unauthorized = () => (++refusals < 2 ? ((next = unauthorized), new Response("", { status: 401 })) : new Response("", { status: 401 }));
  next = unauthorized;
  await expect(gmail.read("d1")).rejects.toEqual(new MailboxError("signIn"));
  expect(tokens).toEqual([false, true]);
  tokens.length = 0;
  next = () => new Response("", { status: 401 });
  expect(await gmail.read("d1")).toEqual({ revision: "m9", content });
  expect(tokens).toEqual([false, true]);
  next = () => new Response("Invalid To header: SECRET", { status: 400 });
  const refused = await gmail.send("d1", content, null, "<m@x>").catch((e: unknown) => e);
  expect(refused).toEqual(new MailboxError("refused", "invalid"));
  expect(String((refused as Error).message)).not.toContain("SECRET");
});

test("a display name that isn't ASCII is encoded alone: each address and the commas between them stay as they are", () => {
  const raw = Buffer.from(rawOf({ ...content, to: ["José Núñez <jose@example.com>", '"Ana, Lé" <ana@example.com>', "bob@example.com"] }), "base64url").toString(
    "utf8",
  );
  const to = raw.split("\r\n").find((line) => line.startsWith("To: "))!;
  expect(to).toMatch(/^To: =\?UTF-8\?B\?[^?]+\?= <jose@example\.com>, =\?UTF-8\?B\?[^?]+\?= <ana@example\.com>, bob@example\.com$/);
  expect(contentOf(parsed(rawOf({ ...content, to: ["José Núñez <jose@example.com>", "Ana, Lé <ana@example.com>"] }))).to).toEqual([
    "José Núñez <jose@example.com>",
    "Ana, Lé <ana@example.com>",
  ]);
});

test.each([{ data: "" }, {}])("a body Gmail keeps apart, by an attachment id, is fetched: never read as empty (%o)", async (given) => {
  const urls: string[] = [];
  const fakeGmail = (async (url: string | URL) => {
    urls.push(String(url));
    if (String(url).includes("/attachments/")) return Response.json({ data: Buffer.from("A long reply.").toString("base64url") });
    return Response.json({
      id: "d1",
      message: {
        id: "m3",
        payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: "Hi" }], body: { attachmentId: "att1", ...given, size: 900_000 } },
      },
    });
  }) as typeof fetch;
  const read = await gmailMailbox(async () => "TOKEN", fakeGmail).read("d1");
  expect(read?.content.body).toBe("A long reply.");
  expect(urls.at(-1)).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/m3/attachments/att1");
});

test("a reply is threaded under its thread's last message; an update replaces the draft; a sent message is found by its mark", async () => {
  const requests: { method: string; url: string; body: unknown }[] = [];
  const answers: Record<string, () => Response> = {
    "GET /threads/t1": () =>
      Response.json({
        messages: [
          { id: "x1", payload: { headers: [{ name: "Message-ID", value: "<first@mail>" }] } },
          {
            id: "x2",
            payload: {
              headers: [
                { name: "Message-ID", value: "<last@mail>" },
                { name: "References", value: "<first@mail>" },
              ],
            },
          },
        ],
      }),
    "POST /drafts": () => Response.json({ id: "d2", message: { id: "m1" } }),
    "PUT /drafts/d2": () => Response.json({ id: "d2", message: { id: "m2" } }),
    "GET /messages": () => Response.json({ messages: [{ id: "s1" }] }),
    "GET /messages/s1": () => Response.json({ id: "s1", internalDate: "1767000000000" }),
  };
  const fakeGmail = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace("/gmail/v1/users/me", "");
    const method = init?.method ?? "GET";
    requests.push({ method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return (answers[`${method} ${path}`] ?? (() => new Response("", { status: 404 })))();
  }) as typeof fetch;
  const gmail = gmailMailbox(async () => "TOKEN", fakeGmail);
  const { reply: _, ...fresh } = content;

  const made = await gmail.create(fresh, "t1");
  expect(made).toMatchObject({ draftId: "d2", revision: "m1", content: { reply: { inReplyTo: "<last@mail>", references: "<first@mail> <last@mail>" } } });
  expect(requests.at(-1)).toMatchObject({ method: "POST", body: { message: { threadId: "t1" } } });
  expect(await gmail.update("d2", made.content, "t1")).toEqual({ revision: "m2" });
  expect(requests.at(-1)).toMatchObject({ method: "PUT", body: { id: "d2", message: { threadId: "t1" } } });

  expect(await gmail.findSent("<mark@example.com>")).toEqual({ messageId: "s1", at: new Date(1767000000000) });
  expect(decodeURIComponent(requests.at(-2)!.url)).toContain("q=rfc822msgid:<mark@example.com>");
  answers["GET /messages"] = () => Response.json({});
  expect(await gmail.findSent("<other@example.com>")).toBeNull();
  expect(await gmail.sentFromDraft("d2", { revision: "m2", content })).toBeNull();
});

test.each([
  [403, false, new MailboxError("signIn")],
  [404, true, new MailboxError("refused", "gone")],
  [429, true, new MailboxError("refused", "quota")],
  [413, true, new MailboxError("refused", "tooLarge")],
  [500, false, new MailboxError("unreachable")],
])("Gmail's %i on a %s write is told by its kind alone", async (status, write, expected) => {
  const gmail = gmailMailbox(async () => "TOKEN", (async () => new Response("SECRET words", { status })) as typeof fetch);
  const call = write ? gmail.update("d1", content, null) : gmail.read("d1");
  await expect(call).rejects.toEqual(expected);
});

test("an answer that isn't JSON leaves a write's outcome unknown and a read unreachable", async () => {
  const gmail = gmailMailbox(async () => "TOKEN", (async () => new Response("<html>", { status: 200 })) as typeof fetch);
  await expect(gmail.update("d1", content, null)).rejects.toEqual(new MailboxError("unknown"));
  await expect(gmail.read("d1")).rejects.toEqual(new MailboxError("unreachable"));
  await expect(gmail.account()).rejects.toEqual(new MailboxError("unreachable"));
});
