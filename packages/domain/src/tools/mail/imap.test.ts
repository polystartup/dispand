import { connect as connectTcp, createServer, type Socket } from "node:net";
import { BlockList } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { call } from "@orpc/server";
import { asc, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { pollItems, runs, triggers } from "../../db/schema.ts";
import { Engine } from "../../engine/engine.ts";
import { Scheduler } from "../../engine/scheduler.ts";
import { FakeAdapter } from "../../engine/test-support.ts";
import { router } from "../../rpc/router.ts";
import { asCli, ownerContext, runnerWithClis } from "../../runners/test-support.ts";
import { strictCompatible } from "../../cloud/model-client.ts";
import { catalogEntry } from "../catalog.ts";
import { ToolError } from "../errors.ts";
import { InstalledTools } from "../executor.ts";
import { createMcpConnector, type ToolTarget } from "../mcp.ts";
import { ownAddresses } from "../network.ts";
import { pollCaller } from "../poll.ts";
import { htmlText, imapServer, mailReason, type MailServerOptions } from "./imap.ts";
import { smtpReason } from "./smtp.ts";
import { startTestMailServer, type TestMailServer } from "./test-mail-server.ts";

// Against GreenMail, a throwaway IMAP server in a container: never a real person's mailbox.

let mail: TestMailServer;
beforeAll(async () => {
  mail = await startTestMailServer();
}, 180_000);
afterAll(() => mail?.stop(), 60_000);

const ADDRESS = "mail+imap://mail.test:993?smtp=mail.test:465";
const signal = () => new AbortController().signal;
const target = (more: Partial<ToolTarget> = {}): ToolTarget => ({
  url: ADDRESS,
  transport: "streamable-http",
  headers: { address: mail.user, user: mail.user, password: mail.password },
  catalogId: "imap",
  ...more,
});

/** The connector as the app builds it, with the test server's CA and ports, and `mail.test` resolving to it. */
function connector(options: Partial<MailServerOptions> = {}) {
  const lookups: string[] = [];
  const tools = createMcpConnector({
    inProcess: [
      imapServer({
        blocked: new BlockList(),
        lookup: async (host) => {
          lookups.push(host);
          return ["127.0.0.1"];
        },
        ports: { 993: mail.ports.imaps, 143: mail.ports.imap, 465: mail.ports.smtps, 587: mail.ports.smtp },
        ca: mail.ca,
        ...options,
      }),
    ],
  });
  return { tools, lookups };
}

const message = (subject: string, body: string) =>
  `From: Alex Doe <alex@mail.test>\r\nTo: someone@mail.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replaceAll(" ", "-")}@mail.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;

const withAttachment = (subject: string) =>
  [
    "From: Alex Doe <alex@mail.test>",
    "To: someone@mail.test",
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<html><head><style>p{color:red}</style></head><body><p>The quote is <b>attached</b>.</p><p>Thanks &amp; regards</p></body></html>",
    "--b1",
    'Content-Type: application/pdf; name="quote.pdf"',
    'Content-Disposition: attachment; filename="quote.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("%PDF-1.4 a test quote").toString("base64"),
    "--b1--",
    "",
  ].join("\r\n");

/** Puts messages in a folder straight through the test server's plain port, as if they had arrived. */
async function deliver(folder: string, messages: { raw: string; at: Date }[]) {
  const client = new ImapFlow({ host: "127.0.0.1", port: mail.ports.imap, secure: false, auth: { user: mail.user, pass: mail.password }, logger: false });
  await client.connect();
  try {
    if (folder !== "INBOX") await client.mailboxCreate(folder).catch(() => undefined);
    for (const m of messages) await client.append(folder, m.raw, [], m.at);
  } finally {
    await client.logout();
  }
}

describe("reading a mailbox", () => {
  test("lists its actions after signing in, searches newest first, reads a message as text and an attachment as a file", async () => {
    await deliver("Read", [
      { raw: message("Lunch", "See you at noon?"), at: new Date(Date.now() - 2 * 3600_000) },
      { raw: withAttachment("Quote"), at: new Date(Date.now() - 3600_000) },
    ]);
    const { tools } = connector();
    expect((await tools.listActions(target())).map((a) => [a.name, a.readOnly === true])).toEqual([
      ["search_messages", true],
      ["get_message", true],
      ["get_attachment", true],
      ["create_draft", false],
      ["send_message", false],
    ]);
    const found = await tools.callAction(target(), "search_messages", { folder: "Read" }, signal());
    const messages = found.structured!.messages as { id: string; subject: string; from: string }[];
    expect(messages.map((m) => [m.subject, m.from])).toEqual([
      ["Quote", "Alex Doe <alex@mail.test>"],
      ["Lunch", "Alex Doe <alex@mail.test>"],
    ]);
    expect(messages[0]!.id).toMatch(/^\d+:\d+$/);
    // The user is the address: shown where it appears, while the password is redacted.
    expect(found.structured!.messages).toMatchObject([{ to: "someone@mail.test" }, { to: "someone@mail.test" }]);
    expect(found.structured!.next).toBeUndefined();

    const read = await tools.callAction(target(), "get_message", { folder: "Read", id: messages[0]!.id }, signal());
    expect(read.structured).toMatchObject({
      subject: "Quote",
      from: "Alex Doe <alex@mail.test>",
      text: "The quote is attached.\nThanks & regards",
      attachments: [{ index: 0, name: "quote.pdf", type: "application/pdf", size: 21 }],
    });
    const attachment = await tools.callAction(target(), "get_attachment", { folder: "Read", id: messages[0]!.id, attachment: 0 }, signal());
    expect(attachment.files).toEqual([{ name: "quote.pdf", bytes: Buffer.from("%PDF-1.4 a test quote") }]);

    const narrowed = await tools.callAction(target(), "search_messages", { folder: "Read", query: "noon" }, signal());
    expect((narrowed.structured!.messages as { subject: string }[]).map((m) => m.subject)).toEqual(["Lunch"]);
  });

  test("`since` keeps what came at or after it, and pages of 50 follow their cursor", async () => {
    // A fixed morning: GreenMail reads an APPEND date's hour on a 12-hour clock, so a 12:xx UTC date would be stored as 00:xx.
    const start = Date.parse("2026-11-12T08:00:00Z");
    await deliver(
      "Bulk",
      Array.from({ length: 53 }, (_, i) => ({ raw: message(`Bulk ${i}`, "x"), at: new Date(start + i * 60_000) })),
    );
    const { tools } = connector();
    const first = await tools.callAction(target(), "search_messages", { folder: "Bulk" }, signal());
    const page = first.structured!.messages as { subject: string }[];
    expect(page).toHaveLength(50);
    expect(page[0]!.subject).toBe("Bulk 52");
    const second = await tools.callAction(target(), "search_messages", { folder: "Bulk", cursor: first.structured!.next }, signal());
    expect((second.structured!.messages as { subject: string }[]).map((m) => m.subject)).toEqual(["Bulk 2", "Bulk 1", "Bulk 0"]);
    expect(second.structured!.next).toBeUndefined();
    const since = await tools.callAction(target(), "search_messages", { folder: "Bulk", since: new Date(start + 50 * 60_000).toISOString() }, signal());
    expect((since.structured!.messages as { subject: string }[]).map((m) => m.subject)).toEqual(["Bulk 52", "Bulk 51", "Bulk 50"]);
  });

  test("a missing folder, message or attachment is a reason of Dispand's own", async () => {
    const { tools } = connector();
    await expect(tools.callAction(target(), "search_messages", { folder: "Nope" }, signal())).rejects.toMatchObject({
      say: { key: "tools.fail.mailboxNotFound" },
    });
    await expect(tools.callAction(target(), "get_message", { id: "1:999999" }, signal())).rejects.toMatchObject({ say: { key: "tools.fail.messageNotFound" } });
  });
});

test("HTML becomes text: blocks on their own lines, entities decoded, an out-of-range one replaced", () => {
  expect(htmlText("<style>x{}</style><p>One &amp; two</p><p>&#x1F600; &#1114112; &bogus;</p>")).toBe("One & two\n\u{1F600} \ufffd &bogus;");
  expect(htmlText("<scr<script>x</script>ipt>alert(1)</script>")).not.toContain("<");
  expect(htmlText("<HEAD><title>t</title><header>h</header></head><b>Bold</b> a < b<br/>c</span><brx>d<style>x")).toBe("Bold a  b\ncd");
});

test("HTML becomes text in linear time, whatever a sender crafts", () => {
  const started = performance.now();
  for (const crafted of ["<script".repeat(300_000), "</style<style".repeat(200_000), "<".repeat(2_000_000), `${" ".repeat(2_000_000)}x`, "<br".repeat(500_000)])
    htmlText(crafted);
  expect(performance.now() - started).toBeLessThan(2_000);
});

/** A message's source and flags, read straight through the test server's plain port. */
async function rawOf(folder: string, subject: string) {
  const client = new ImapFlow({ host: "127.0.0.1", port: mail.ports.imap, secure: false, auth: { user: mail.user, pass: mail.password }, logger: false });
  await client.connect();
  try {
    await client.mailboxOpen(folder);
    for await (const m of client.fetch("1:*", { source: true, flags: true, envelope: true }))
      if (m.envelope?.subject === subject) return { source: m.source!.toString(), flags: [...(m.flags ?? [])] };
    return undefined;
  } finally {
    await client.logout();
  }
}

/** Deletes a folder's messages with this subject, straight through the test server's plain port. */
async function removeFrom(folder: string, subject: string) {
  const client = new ImapFlow({ host: "127.0.0.1", port: mail.ports.imap, secure: false, auth: { user: mail.user, pass: mail.password }, logger: false });
  await client.connect();
  try {
    await client.mailboxOpen(folder);
    const found = await client.search({ subject });
    if (found && found.length > 0) await client.messageDelete(found);
  } finally {
    await client.logout();
  }
}

describe("drafting", () => {
  test("saves a new message, and a reply in its thread, in Drafts, made when missing; nothing is sent", async () => {
    await deliver("Asks", [{ raw: message("Budget", "Can you send it?"), at: new Date() }]);
    const { tools } = connector();
    const found = await tools.callAction(target(), "search_messages", { folder: "Asks" }, signal());
    const [asked] = found.structured!.messages as { id: string }[];

    const reply = await tools.callAction(target(), "create_draft", { replyToMessageId: asked!.id, folder: "Asks", body: "Here it is." }, signal());
    expect(reply.structured).toMatchObject({ folder: "Drafts", to: "alex@mail.test", subject: "Re: Budget" });
    const fresh = await tools.callAction(
      target(),
      "create_draft",
      { to: "sam@mail.test, kim@mail.test", cc: "lee@mail.test", subject: "Hello", body: "Hi all" },
      signal(),
    );
    expect(fresh.structured).toMatchObject({ folder: "Drafts", subject: "Hello" });

    const replied = await rawOf("Drafts", "Re: Budget");
    expect(replied?.flags).toEqual(expect.arrayContaining(["\\Draft"]));
    expect(replied?.source).toMatch(/^From: someone@mail\.test\r$/m);
    expect(replied?.source).toMatch(/^In-Reply-To: <Budget@mail\.test>\r$/m);
    expect(replied?.source).toMatch(/^References: <Budget@mail\.test>\r$/m);
    expect(replied?.source).toContain("Here it is.");
    expect((await rawOf("Drafts", "Hello"))?.source).toMatch(/^Cc: lee@mail\.test\r$/m);
    // Nothing went out: the only messages are the ones delivered and the drafts.
    expect(await rawOf("INBOX", "Re: Budget")).toBeUndefined();

    // A tool saved before its address was kept drafts from its user, which is the address by default.
    const older = target({ headers: { user: mail.user, password: mail.password } });
    const untitled = await tools.callAction(older, "create_draft", { to: "sam@mail.test", body: "No subject" }, signal());
    expect(untitled.structured).toMatchObject({ folder: "Drafts", subject: "" });
    await expect(
      tools.callAction(target(), "create_draft", { to: "sam@mail.test", subject: "Huge", body: "x".repeat(17 * 1024 * 1024) }, signal()),
    ).rejects.toMatchObject({ say: { key: "tools.fail.mailTooLarge" } });

    await expect(tools.callAction(target(), "create_draft", { replyToMessageId: "1:999999", body: "x" }, signal())).rejects.toMatchObject({
      say: { key: "tools.fail.messageNotFound" },
    });
  });
});

describe("sending", () => {
  test("sends through SMTP and keeps a copy in Sent; it asks by default, and an install may turn it off", async () => {
    const { tools } = connector();
    expect((await tools.listActions(target())).map((a) => a.name)).toContain("send_message");
    expect(catalogEntry("imap")?.unasked).not.toContain("send_message");
    const sent = await tools.callAction(target(), "send_message", { to: mail.user, subject: "Sent now", body: "Hello" }, signal());
    expect(sent.structured).toEqual({ sent: true, to: mail.user, subject: "Sent now" });
    await expect.poll(async () => (await rawOf("INBOX", "Sent now"))?.source).toContain("Hello");
    expect((await rawOf("Sent", "Sent now"))?.flags).toEqual(["\\Seen"]);
    // A reply threads, yet takes nobody from the original: the question showed every recipient.
    await deliver("Replies", [{ raw: message("Plan", "OK?"), at: new Date() }]);
    const [plan] = (await tools.callAction(target(), "search_messages", { folder: "Replies" }, signal())).structured!.messages as { id: string }[];
    const reply = { replyToMessageId: plan!.id, folder: "Replies", body: "Yes" };
    expect(await tools.callAction(target(), "send_message", reply, signal())).toMatchObject({
      isError: true,
      text: expect.stringMatching(/at to[^]*at subject/),
    });
    await tools.callAction(target(), "send_message", { ...reply, to: mail.user, subject: "Re: Plan" }, signal());
    expect((await rawOf("Sent", "Re: Plan"))?.source).toMatch(/^In-Reply-To: <Plan@mail\.test>\r$/m);
    // The inbox is shared with the other tests: what arrived there goes.
    await expect.poll(async () => (await rawOf("INBOX", "Re: Plan")) !== undefined).toBe(true);
    for (const subject of ["Sent now", "Re: Plan"]) await removeFrom("INBOX", subject);
    await expect(tools.callAction(target(), "send_message", { to: " ", subject: "Nobody", body: "x" }, signal())).rejects.toMatchObject({
      say: { key: "tools.fail.mailNoRecipient" },
    });

    // DISPAND_MAIL_SMTP=off: not listed, and refused like any unlisted action.
    const off = connector({ smtp: false }).tools;
    expect((await off.listActions(target())).map((a) => a.name)).not.toContain("send_message");
    const refused = await off.callAction(target(), "send_message", { to: mail.user, subject: "Never", body: "x" }, signal());
    expect(refused.isError).toBe(true);
    expect(await rawOf("INBOX", "Never")).toBeUndefined();
  });

  test("SMTP is refused like IMAP: no STARTTLS on 587 (the password never sent), a certificate for another name, Dispand's own addresses", async () => {
    // GreenMail's plain SMTP port offers no STARTTLS.
    const plain = "mail+imap://mail.test:993?smtp=mail.test:587";
    const send = (tools: ReturnType<typeof connector>["tools"], url: string, subject: string) =>
      tools.callAction(target({ url }), "send_message", { to: mail.user, subject, body: "x" }, signal());
    await expect(send(connector().tools, plain, "Plain")).rejects.toMatchObject({ say: { key: "tools.fail.mailNoTls", values: { host: "mail.test" } } });

    // A server of our own that records every byte: the password never reaches it.
    const received: Buffer[] = [];
    const server = createServer((socket: Socket) => {
      socket.write("220 the server's own banner\r\n");
      socket.on("data", (data) => {
        received.push(Buffer.from(data));
        if (/^EHLO/i.test(data.toString())) socket.write("250-hello\r\n250 AUTH PLAIN LOGIN\r\n");
        else socket.write("502 the server's own refusal\r\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    const recorded = send(connector({ ports: { 993: mail.ports.imaps, 587: port } }).tools, plain, "Recorded");
    await expect(recorded).rejects.toMatchObject({ say: { key: "tools.fail.mailNoTls" } });
    await expect(recorded).rejects.not.toThrow(/own banner|own refusal/);
    expect(Buffer.concat(received).toString()).not.toContain(Buffer.from(`\0${mail.user}\0${mail.password}`).toString("base64"));
    expect(Buffer.concat(received).toString()).not.toContain(mail.password);

    // The SMTP server's certificate is for mail.test, not other.test.
    await expect(send(connector().tools, "mail+imap://mail.test:993?smtp=other.test:465", "Other")).rejects.toMatchObject({
      say: { key: "tools.fail.mailCertificate", values: { host: "other.test" } },
    });
    const blocked = new BlockList();
    blocked.addSubnet("198.18.0.0", 15, "ipv4");
    const own = connector({ blocked, lookup: async (host) => (host === "smtp.test" ? ["198.18.0.5"] : ["127.0.0.1"]) }).tools;
    await expect(send(own, "mail+imap://mail.test:993?smtp=smtp.test:465", "Own")).rejects.toMatchObject({
      say: { key: "tools.fail.ownAddress", values: { host: "smtp.test" } },
    });
    for (const subject of ["Plain", "Recorded", "Other", "Own"]) expect(await rawOf("INBOX", subject)).toBeUndefined();
  });

  test("an install's own way to the SMTP server carries bytes only: the checked IP and the real port go to it, and TLS, the certificate and STARTTLS stay Dispand's", async () => {
    // The opener an install gives, here a plain TCP connection to the throwaway server: it never sees the TLS inside.
    const opened: { host: string; ip: string; port: number }[] = [];
    const real: Record<number, number> = { 465: mail.ports.smtps, 587: mail.ports.smtp };
    const openSmtp = async (to: { host: string; ip: string; port: number }) => {
      opened.push(to);
      const socket = connectTcp(real[to.port]!, to.ip);
      await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
      return socket;
    };
    const send = (url: string, subject: string, more: Partial<MailServerOptions> = {}) =>
      connector({ openSmtp, ...more }).tools.callAction(target({ url }), "send_message", { to: mail.user, subject, body: "x" }, signal());
    await send("mail+imap://mail.test:993?smtp=mail.test:465", "Through");
    expect(opened).toEqual([{ host: "mail.test", ip: "127.0.0.1", port: 465 }]);
    await expect.poll(async () => (await rawOf("INBOX", "Through")) !== undefined).toBe(true);
    await removeFrom("INBOX", "Through");
    // The same refusals as a direct connection: a certificate for another name, no STARTTLS on 587.
    await expect(send("mail+imap://mail.test:993?smtp=other.test:465", "Other")).rejects.toMatchObject({
      say: { key: "tools.fail.mailCertificate", values: { host: "other.test" } },
    });
    await expect(send("mail+imap://mail.test:993?smtp=mail.test:587", "Plain")).rejects.toMatchObject({ say: { key: "tools.fail.mailNoTls" } });
    // Dispand's own addresses are refused before the opener is asked; an opener that fails is a reason of Dispand's own.
    const blocked = new BlockList();
    blocked.addSubnet("198.18.0.0", 15, "ipv4");
    opened.length = 0;
    await expect(
      send("mail+imap://mail.test:993?smtp=smtp.test:465", "Own", { blocked, lookup: async (host) => (host === "smtp.test" ? ["198.18.0.5"] : ["127.0.0.1"]) }),
    ).rejects.toMatchObject({ say: { key: "tools.fail.ownAddress" } });
    expect(opened).toEqual([]);
    const failing = connector({ openSmtp: async () => Promise.reject(new Error("the relay's own words")) }).tools;
    const refused = failing.callAction(target(), "send_message", { to: mail.user, subject: "Failing", body: "x" }, signal());
    await expect(refused).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    await expect(refused).rejects.not.toThrow(/own words/);
    // The opener's own certificate failure (its relay's, say) is not the mail server's.
    const relayCert = Object.assign(new Error("relay"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    await expect(
      connector({ openSmtp: async () => Promise.reject(relayCert) }).tools.callAction(
        target(),
        "send_message",
        { to: mail.user, subject: "Failing", body: "x" },
        signal(),
      ),
    ).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    // A relay that accepts, then closes before 465's TLS is unreachable, as a direct connection would say, not "no encryption".
    const closing = createServer((socket: Socket) => socket.destroy());
    await new Promise<void>((resolve) => closing.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void closing.close());
    const closingPort = (closing.address() as { port: number }).port;
    const closed = connector({
      openSmtp: async (to) => {
        const socket = connectTcp(closingPort, to.ip);
        await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
        return socket;
      },
    }).tools.callAction(
      target({ url: "mail+imap://mail.test:993?smtp=mail.test:465" }),
      "send_message",
      { to: mail.user, subject: "Closed", body: "x" },
      signal(),
    );
    await expect(closed).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    // A call that ends while the opener works ends there: the opener gets the call's signal.
    const call = new AbortController();
    let reached = false;
    const ending = connector({
      openSmtp: (_to, opening) =>
        new Promise((_resolve, reject) => {
          opening.addEventListener("abort", () => ((reached = true), reject(new Error("aborted"))), { once: true });
          call.abort();
        }),
    }).tools.callAction(target(), "send_message", { to: mail.user, subject: "Ending", body: "x" }, call.signal);
    await expect(ending).rejects.toMatchObject({ say: { key: "tools.fail.cancelled" } });
    expect(reached).toBe(true);
    for (const subject of ["Other", "Plain", "Own", "Failing", "Ending"]) expect(await rawOf("INBOX", subject)).toBeUndefined();
  });

  test("a call that ends while the SMTP server talks closes the connection: nothing goes out after it", async () => {
    // A server that greets, then never answers: the exchange is in flight when the call ends.
    let closed = false;
    let connected = false;
    const server = createServer((socket: Socket) => {
      connected = true;
      // Read what comes, or its end is never seen.
      socket.resume();
      socket.write("220 the server's own banner\r\n");
      socket.on("close", () => void (closed = true));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    const call = new AbortController();
    const sending = connector({ ports: { 993: mail.ports.imaps, 587: port } }).tools.callAction(
      target({ url: "mail+imap://mail.test:993?smtp=mail.test:587" }),
      "send_message",
      { to: mail.user, subject: "Stalled", body: "x" },
      call.signal,
    );
    setTimeout(() => call.abort(), 1_000);
    await expect(sending).rejects.toThrow();
    expect(connected).toBe(true);
    await expect.poll(() => closed).toBe(true);
  });

  test("an SMTP failure is one of Dispand's reasons", () => {
    const reasons: [unknown, string][] = [
      [{ code: "EAUTH" }, "tools.fail.mailSignIn"],
      [{ code: "ETLS" }, "tools.fail.mailNoTls"],
      [{ code: "ESOCKET", originalCode: "ERR_TLS_CERT_ALTNAME_INVALID" }, "tools.fail.mailCertificate"],
      [{ code: "ETIMEDOUT" }, "tools.fail.timeout"],
      [{ code: "ECONNECTION" }, "tools.fail.unreachable"],
      [{ code: "EENVELOPE", command: "RCPT TO" }, "tools.fail.mailNoRecipient"],
      [{ code: "EENVELOPE", command: "MAIL FROM" }, "tools.fail.unreachable"],
      [undefined, "tools.fail.unreachable"],
    ];
    for (const [error, key] of reasons)
      expect(smtpReason(error, "smtp.test").say).toEqual(key === "tools.fail.mailNoRecipient" ? { key } : { key, values: { host: "smtp.test" } });
    // A reason of Dispand's own (an own address, a timeout) stays as it is.
    expect(smtpReason(new ToolError("tools.fail.ownAddress", { host: "smtp.test" }), "other.test").say.key).toBe("tools.fail.ownAddress");
  });
});

describe("fields a person approved", () => {
  const said = async (tools: ReturnType<typeof connector>["tools"], action: string, args: Record<string, unknown>) =>
    tools.callAction(target(), action, args, signal()).then(
      (result) => (result.isError ? result.text : null),
      (error: ToolError) => `${error.say.key} ${JSON.stringify(error.say.values)}`,
    );

  /** The actions that change something: a new one is named here, and one marked as a read fails. */
  const WRITES = ["create_draft", "send_message"];

  test("a write refuses by name, before it connects, a field it doesn't have, and every action one of another type", async () => {
    const { tools, lookups } = connector();
    const actions = await tools.listActions(target());
    expect(actions.filter((a) => !a.readOnly).map((a) => a.name)).toEqual(WRITES);
    lookups.length = 0;
    for (const { name, inputSchema } of actions) {
      const properties = inputSchema.properties as Record<string, { type: string }>;
      const valid = Object.fromEntries(Object.entries(properties).map(([field, { type }]) => [field, type === "integer" ? 0 : "x"]));
      if (WRITES.includes(name)) expect(await said(tools, name, { ...valid, bcc: "legal@mail.test" }), name).toContain("bcc");
      for (const field of Object.keys(properties)) expect(await said(tools, name, { ...valid, [field]: ["x"] }), name).toMatch(new RegExp(`\\b${field}\\b`));
    }
    expect(lookups).toEqual([]);
  });

  test("no action is sent to a model provider in strict mode: each has an optional field, or a limit it may refuse", async () => {
    const actions = await connector().tools.listActions(target());
    expect(actions).toHaveLength(5);
    expect(actions.filter((a) => strictCompatible(a.inputSchema)).map((a) => a.name)).toEqual([]);
  });

  test("a read ignores a field it doesn't have: a saved poll may give another provider's", async () => {
    await deliver("Polled", [{ raw: withAttachment("Offer"), at: new Date() }]);
    const { tools } = connector();
    const searched = await tools.callAction(target(), "search_messages", { folder: "Polled", pageSize: 50 }, signal());
    expect(searched.structured).toMatchObject({ messages: [{ subject: "Offer" }] });
    const [{ id }] = searched.structured!.messages as [{ id: string }];
    expect(await said(tools, "get_message", { folder: "Polled", id, format: "full" })).toBeNull();
    expect(await said(tools, "get_attachment", { folder: "Polled", id, attachment: 0, format: "full" })).toBeNull();
  });

  test("`null` in an optional field is the field left out, and a cursor may be a number", async () => {
    await deliver("Nulls", [
      { raw: message("First", "One"), at: new Date(Date.now() - 3600_000) },
      { raw: message("Second", "Two"), at: new Date() },
    ]);
    const { tools } = connector();
    const subjects = async (args: Record<string, unknown>) => {
      const found = await tools.callAction(target(), "search_messages", { folder: "Nulls", ...args }, signal());
      return (found.structured?.messages as { id: string; subject: string }[] | undefined)?.map((m) => [m.subject, m.id]) ?? found.text;
    };
    const all = await subjects({});
    expect(all).toEqual([
      ["Second", expect.any(String)],
      ["First", expect.any(String)],
    ]);
    expect(await subjects({ query: null, since: null, cursor: null })).toEqual(all);
    expect(await subjects({ cursor: 99 })).toEqual(all);
    expect(await subjects({ cursor: Number(all[0]![1]!.split(":")[1]) })).toEqual([all[1]]);

    const nulls = { cc: null, replyToMessageId: null, folder: null, body: "x" };
    expect(await said(tools, "create_draft", { ...nulls, to: null, subject: "Null draft" })).toBeNull();
    expect((await rawOf("Drafts", "Null draft"))?.source).not.toMatch(/^(To|Cc):/m);
    expect(await said(tools, "send_message", { ...nulls, to: mail.user, subject: "Null sent" })).toBeNull();
    expect((await rawOf("Sent", "Null sent"))?.source).not.toMatch(/^Cc:/m);
    await expect.poll(async () => (await rawOf("INBOX", "Null sent")) !== undefined).toBe(true);
    await removeFrom("INBOX", "Null sent");
    // A required field, or one the action doesn't have, is still refused by name.
    for (const field of ["to", "bcc"]) expect(await said(tools, "send_message", { to: mail.user, subject: "x", body: "x", [field]: null })).toContain(field);
  });

  test("a folder without a message to reply to changes nothing: the new message is saved or sent", async () => {
    const { tools } = connector();
    for (const [name, folder] of [
      ["create_draft", "Drafts"],
      ["send_message", "Sent"],
    ] as const) {
      expect(await said(tools, name, { to: mail.user, subject: "No reply", body: "As written", folder: "INBOX" }), name).toBeNull();
      expect((await rawOf(folder, "No reply"))?.source, name).toContain("As written");
    }
    await expect.poll(async () => (await rawOf("INBOX", "No reply")) !== undefined).toBe(true);
    await removeFrom("INBOX", "No reply");
  });

  test("a reply to a message without a Message-ID, which could join no thread, is refused before anything is saved or sent", async () => {
    await deliver("Unthreaded", [{ raw: message("Loose", "OK?").replace(/^Message-ID:.*\r\n/m, ""), at: new Date() }]);
    const { tools } = connector();
    const found = await tools.callAction(target(), "search_messages", { folder: "Unthreaded" }, signal());
    const [loose] = found.structured!.messages as { id: string }[];
    const reply = { to: mail.user, subject: "Re: Loose", body: "Yes", replyToMessageId: loose!.id, folder: "Unthreaded" };
    for (const name of ["create_draft", "send_message"]) expect(await said(tools, name, reply), name).toMatch(/^tools\.fail\.mailNoMessageId /);
    for (const folder of ["Drafts", "Sent", "INBOX"]) expect(await rawOf(folder, "Re: Loose").catch(() => undefined)).toBeUndefined();
  });

  test("an address that isn't one is refused by name: nothing is saved or sent to the others", async () => {
    const { tools } = connector();
    for (const name of ["create_draft", "send_message"])
      for (const people of [{ to: `${mail.user}, legal` }, { to: mail.user, cc: "legal" }, { to: "legal" }])
        expect(await said(tools, name, { ...people, subject: "Half addressed", body: "x" }), name).toMatch(/mailBadAddress.*legal/);
    for (const folder of ["Drafts", "Sent", "INBOX"]) expect(await rawOf(folder, "Half addressed").catch(() => undefined)).toBeUndefined();
  });

  test("every field of every write changes the message it makes", async () => {
    await deliver("Contracts", [{ raw: message("Contract", "Signed?"), at: new Date() }]);
    const { tools } = connector();
    const found = await tools.callAction(target(), "search_messages", { folder: "Contracts" }, signal());
    const [asked] = found.structured!.messages as { id: string }[];
    const args = { to: "sam@mail.test", cc: "lee@mail.test", subject: "The contract", body: "Yes", replyToMessageId: asked!.id, folder: "Contracts" };
    /** The refusal, or the newest message of `folder` without what differs each time. */
    const made = async (action: string, folder: string, given: Record<string, unknown>) => {
      const refused = await said(tools, action, given);
      if (refused !== null) return refused;
      const client = new ImapFlow({ host: "127.0.0.1", port: mail.ports.imap, secure: false, auth: { user: mail.user, pass: mail.password }, logger: false });
      await client.connect();
      try {
        await client.mailboxOpen(folder);
        const newest = await client.fetchOne("*", { source: true });
        return (newest as { source: Buffer }).source.toString().replace(/^(Message-ID|Date):.*\r\n/gim, "");
      } finally {
        await client.logout();
      }
    };
    const writes = (await tools.listActions(target())).filter((a) => WRITES.includes(a.name));
    const folders: Record<string, string> = { create_draft: "Drafts", send_message: "Sent" };
    expect(Object.keys(folders)).toEqual(WRITES);
    for (const { name, inputSchema } of writes) {
      // A field added to the action is added here.
      expect(Object.keys(inputSchema.properties as object).sort()).toEqual(Object.keys(args).sort());
      const whole = await made(name, folders[name]!, args);
      expect(whole).toContain("Subject: The contract");
      for (const field of Object.keys(args))
        expect(await made(name, folders[name]!, Object.fromEntries(Object.entries(args).filter(([key]) => key !== field))), `${name}: ${field}`).not.toBe(
          whole,
        );
    }
  });
});

describe("refusals", () => {
  test("a refused sign-in says so, without the server's words", async () => {
    const { tools } = connector();
    const refused = tools.listActions(target({ headers: { user: mail.user, password: "wrong" } }));
    await expect(refused).rejects.toMatchObject({ say: { key: "tools.fail.mailSignIn", values: { host: "mail.test" } } });
    await expect(refused).rejects.not.toThrow(/AUTHENTICATIONFAILED|credentials|GreenMail|wrong/i);
  });

  test("a certificate no trusted authority signed, or one for another name, is refused", async () => {
    await expect(connector({ ca: undefined }).tools.listActions(target())).rejects.toMatchObject({ say: { key: "tools.fail.mailCertificate" } });
    const other = "mail+imap://other.test:993?smtp=mail.test:465";
    await expect(connector().tools.listActions(target({ url: other }))).rejects.toMatchObject({
      say: { key: "tools.fail.mailCertificate", values: { host: "other.test" } },
    });
  });

  test("port 143 without STARTTLS is refused before the password is sent", async () => {
    // GreenMail's plain IMAP port offers no STARTTLS.
    const plain = "mail+imap://mail.test:143?smtp=mail.test:465";
    await expect(connector().tools.listActions(target({ url: plain }))).rejects.toMatchObject({ say: { key: "tools.fail.mailNoTls" } });

    // A server of our own that records every byte: the password never reaches it.
    const received: Buffer[] = [];
    const server = createServer((socket: Socket) => {
      socket.write("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] the server's own banner\r\n");
      socket.on("data", (data) => {
        received.push(Buffer.from(data));
        const tag = data.toString().split(" ")[0];
        if (/CAPABILITY/i.test(data.toString())) socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
        else socket.write(`${tag} NO the server's own refusal\r\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    const refused = connector({ ports: { 143: port } }).tools.listActions(target({ url: plain }));
    await expect(refused).rejects.toMatchObject({ say: { key: "tools.fail.mailNoTls" } });
    await expect(refused).rejects.not.toThrow(/own banner|own refusal/);
    expect(Buffer.concat(received).toString()).not.toContain(mail.password);
  });

  test("a server announcing more than a message's budget in one answer is cut off before it is read", async () => {
    // Trusted like GreenMail, it answers the first command with a 64 MiB literal and streams it.
    let sent = 0;
    let closed = false;
    const server = createTlsServer({ key: mail.key, cert: mail.cert }, (socket) => {
      socket.on("error", () => undefined);
      socket.on("close", () => void (closed = true));
      socket.write("* OK [CAPABILITY IMAP4rev1] the server's own banner\r\n");
      socket.once("data", () => {
        socket.write("* 1 FETCH (BODY[] {67108864}\r\n");
        const chunk = Buffer.alloc(1024 * 1024, 120);
        const more = () => {
          while (!closed && sent < 64 * 1024 * 1024) {
            sent += chunk.length;
            if (!socket.write(chunk)) return void socket.once("drain", more);
          }
        };
        more();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    const started = Date.now();
    await expect(connector({ ports: { 993: port } }).tools.listActions(target())).rejects.toThrow();
    // Refused at the size it announces, long before the call's deadline, and the connection closed.
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect.poll(() => closed).toBe(true);
    expect(sent).toBeLessThan(64 * 1024 * 1024);
  });

  test("a server that keeps answering in small pieces is cut off once a call has read its limit", async () => {
    // Trusted like GreenMail, each line it sends is small, and it never stops sending them.
    let sent = 0;
    let closed = false;
    const server = createTlsServer({ key: mail.key, cert: mail.cert }, (socket) => {
      socket.on("error", () => undefined);
      socket.on("close", () => void (closed = true));
      socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
      socket.once("data", () => {
        const lines = Buffer.from(`* OK ${"x".repeat(1000)}\r\n`.repeat(1000));
        const more = () => {
          while (!closed && sent < 256 * 1024 * 1024) {
            sent += lines.length;
            if (!socket.write(lines)) return void socket.once("drain", more);
          }
        };
        more();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    await expect(connector({ ports: { 993: port } }).tools.listActions(target())).rejects.toMatchObject({
      say: { key: "tools.fail.mailTooMuch", values: { max: "48 MiB" } },
    });
    await expect.poll(() => closed).toBe(true);
    expect(sent).toBeLessThan(96 * 1024 * 1024);
  });

  test("a search whose headers pass its budget returns the newest whole batches and a cursor for the rest", async () => {
    // Trusted like GreenMail, a scripted server with 30 messages of 300 KB subjects; it answers FETCH oldest first and leaves out the newest (expunged).
    const subject = "s".repeat(300_000);
    const envelope = (uid: number) =>
      `* ${uid} FETCH (UID ${uid} INTERNALDATE "01-Dec-2026 08:00:00 +0000" RFC822.SIZE 10 FLAGS () ENVELOPE (NIL {${subject.length}}\r\n${subject} NIL NIL NIL NIL NIL NIL NIL NIL))\r\n`;
    const server = createTlsServer({ key: mail.key, cert: mail.cert }, (socket) => {
      socket.on("error", () => undefined);
      socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
      let buffered = "";
      socket.on("data", (chunk) => {
        buffered += chunk.toString();
        for (let end = buffered.indexOf("\r\n"); end !== -1; end = buffered.indexOf("\r\n")) {
          const [tag, ...words] = buffered.slice(0, end).split(" ");
          buffered = buffered.slice(end + 2);
          const command = words.join(" ").toUpperCase();
          if (command.startsWith("EXAMINE") || command.startsWith("SELECT")) socket.write("* 30 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 31] ok\r\n");
          else if (command.startsWith("UID SEARCH")) socket.write(`* SEARCH ${Array.from({ length: 30 }, (_, i) => i + 1).join(" ")}\r\n`);
          else if (command.startsWith("UID FETCH")) {
            const asked = words[2]!
              .split(",")
              .map(Number)
              .filter((uid) => uid !== 30);
            for (const uid of asked.sort((x, y) => x - y)) socket.write(envelope(uid));
          } else if (command.startsWith("LOGOUT")) socket.write("* BYE bye\r\n");
          socket.write(`${tag} OK done\r\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const port = (server.address() as { port: number }).port;
    const found = await connector({ ports: { 993: port } }).tools.callAction(target(), "search_messages", {}, signal());
    const page = found.structured as { messages: { id: string }[]; next?: string; note?: string };
    // Two batches of ten pass 4 MiB: 29 to 11 (30 is gone), then the rest from 11 down.
    expect(page.messages.map((m) => m.id)).toEqual(Array.from({ length: 19 }, (_, i) => `7:${29 - i}`));
    expect(page.next).toBe("11");
    expect(page.note).toMatch(/cursor/);
    // What the agent reads is cut at its text limit: the cursor comes before the messages.
    expect(found.text.slice(0, 300)).toContain('"next":"11"');
  });

  test("Dispand's own addresses are refused, when any address of the name is one; the name is resolved once and the socket goes to the checked IP", async () => {
    const own = connector({ blocked: ownAddresses() });
    await expect(connector({ blocked: ownAddresses(), lookup: async () => ["::1"] }).tools.listActions(target())).rejects.toMatchObject({
      say: { key: "tools.fail.ownAddress" },
    });
    await expect(own.tools.listActions(target())).rejects.toMatchObject({ say: { key: "tools.fail.ownAddress", values: { host: "mail.test" } } });
    const blocked = new BlockList();
    blocked.addSubnet("198.18.0.0", 15, "ipv4");
    // A name that answers a public address and one of Dispand's: refused whole, before any connection.
    const rebinding = connector({ blocked, lookup: async () => ["203.0.113.7", "198.18.0.5"] });
    await expect(rebinding.tools.listActions(target())).rejects.toMatchObject({ say: { key: "tools.fail.ownAddress" } });
    const once = connector();
    await once.tools.listActions(target());
    expect(once.lookups).toEqual(["mail.test"]);
  });

  test("a name that doesn't resolve is unreachable, and every failure is one of Dispand's reasons", async () => {
    for (const lookup of [async () => Promise.reject(new Error("ENOTFOUND")), async () => []])
      await expect(connector({ lookup }).tools.listActions(target())).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    const reasons: [unknown, string][] = [
      [{ authenticationFailed: true }, "tools.fail.mailSignIn"],
      [{ tlsFailed: true }, "tools.fail.mailNoTls"],
      [{ code: "ERR_TLS_CERT_ALTNAME_INVALID" }, "tools.fail.mailCertificate"],
      [{ cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }, "tools.fail.mailCertificate"],
      [{ code: "ETIMEDOUT" }, "tools.fail.timeout"],
      [new Error("* BYE the server's own words"), "tools.fail.unreachable"],
      [undefined, "tools.fail.unreachable"],
    ];
    for (const [error, key] of reasons) expect(mailReason(error, "mail.test").say).toEqual({ key, values: { host: "mail.test" } });
  });

  test("a custom tool naming the reserved address, or another entry, gets no server", async () => {
    const { tools, lookups } = connector();
    for (const catalogId of [null, "gmail"])
      await expect(tools.listActions(target({ catalogId }))).rejects.toMatchObject({ say: { key: "tools.fail.unreachable" } });
    // A forbidden port isn't a mailbox's address either.
    await expect(tools.listActions(target({ url: "mail+imap://mail.test:2525?smtp=mail.test:465" }))).rejects.toMatchObject({
      say: { key: "tools.fail.unreachable" },
    });
    expect(lookups).toEqual([]);
  });
});

describe("as a catalog tool", () => {
  async function world() {
    let now = new Date("2026-11-12T09:00:00Z");
    const time = { now: () => now, add: (ms: number) => (now = new Date(now.getTime() + ms)) };
    const context = { ...(await ownerContext()), tools: connector().tools, now: time.now };
    const engine = new Engine(context.db, new FakeAdapter());
    onTestFinished(() => engine.stop());
    const polls = pollCaller(new InstalledTools(context.db, context.secrets, context.tools), { call: async () => Promise.reject(new Error("no runner")) });
    const scheduler = new Scheduler(context.db, engine, { now: time.now, polls });
    return { context, time, scheduler };
  }

  test("installed with an address and an app password; agents can't add one, and a custom address of its scheme is refused", async () => {
    const { context } = await world();
    const refusals: [Record<string, string>, RegExp][] = [
      [{ address: "a@outlook.com", password: "p" }, /connect them with Microsoft 365 mail/],
      [{ address: "a@unknown-domain.test", password: "p" }, /doesn't know the mail servers of unknown-domain.test/],
      [{ address: "a@icloud.com" }, /App password/],
    ];
    for (const [settings, refused] of refusals)
      await expect(call(router.tools.installFromCatalog, { catalogId: "imap", settings }, { context })).rejects.toThrow(refused);
    await expect(call(router.tools.addFromCatalog, { catalogId: "imap" }, { context })).rejects.toThrow(/connected by a person/);
    await expect(call(router.tools.add, { name: "Mine", url: ADDRESS, transport: "streamable-http" }, { context })).rejects.toThrow();
    await expect(
      call(router.tools.create, { name: "Mine", url: ADDRESS, transport: "streamable-http", headers: { password: "x" } }, { context }),
    ).rejects.toThrow();

    const settings = { address: mail.user, password: mail.password, imapHost: "mail.test", imapPort: "993", smtpHost: "mail.test", smtpPort: "465" };
    // The sign-in is checked first: a refused one adds nothing.
    await expect(call(router.tools.installFromCatalog, { catalogId: "imap", settings: { ...settings, password: "wrong" } }, { context })).rejects.toThrow(
      /refused the sign-in/,
    );
    expect(await call(router.tools.list, undefined, { context })).toEqual([]);
    const installed = await call(router.tools.installFromCatalog, { catalogId: "imap", settings }, { context });
    if (!("tool" in installed)) throw new Error("expected a tool");
    expect(installed.tool).toMatchObject({ name: mail.user, url: ADDRESS, catalogId: "imap", signIn: "connected", actionsError: null });
    expect(JSON.stringify(installed.tool)).not.toContain(mail.password);

    // A wrong password shows as a reason when connecting, and filling it again keeps the tool.
    const wrong = await call(router.tools.fillSettings, { id: installed.tool.id, settings: { ...settings, password: "wrong" } }, { context });
    expect(wrong.actionsError).toContain("tools.fail.mailSignIn");
    // Other servers are another address: not this tool's settings.
    await expect(call(router.tools.fillSettings, { id: installed.tool.id, settings: { ...settings, imapPort: "143" } }, { context })).rejects.toThrow(
      /no longer calls/,
    );
  });

  test("its preset polls new messages: a baseline, then one Job per new message", async () => {
    const w = await world();
    const { context } = w;
    const { runnerId } = await runnerWithClis(context);
    const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
    await deliver("INBOX", [{ raw: message("Before", "x"), at: new Date("2026-11-12T08:00:00Z") }]);
    const settings = { address: mail.user, password: mail.password, imapHost: "mail.test", imapPort: "993", smtpHost: "mail.test", smtpPort: "465" };
    const installed = await call(router.tools.installFromCatalog, { catalogId: "imap", settings }, { context });
    if (!("tool" in installed)) throw new Error("expected a tool");
    const id = installed.tool.id;
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [id] }, { context });
    const trigger = await call(
      router.triggers.create,
      { agentId: agent.id, name: "New mail", instructions: "Read it.", config: { kind: "poll", toolId: id, interval: 300, ...catalogEntry("imap")!.poll! } },
      { context },
    );
    await context.db
      .update(triggers)
      .set({ createdAt: new Date("2026-11-12T07:00:00Z") })
      .where(eq(triggers.id, trigger.id));
    const itemsOf = () =>
      context.db.select({ status: pollItems.status }).from(pollItems).where(eq(pollItems.triggerId, trigger.id)).orderBy(asc(pollItems.firstSeen));

    expect(await w.scheduler.tick()).toEqual([]);
    expect(await itemsOf()).toEqual([{ status: "baseline" }]);
    await deliver("INBOX", [{ raw: message("After", "x"), at: new Date("2026-11-12T09:02:00Z") }]);
    w.time.add(5 * 60_000);
    await w.scheduler.tick();
    expect(await itemsOf()).toEqual([{ status: "baseline" }, { status: "started" }]);
    expect(await context.db.select().from(runs).where(eq(runs.triggerId, trigger.id))).toHaveLength(1);
  });
});
