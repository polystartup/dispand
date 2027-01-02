import { createTransport } from "nodemailer";
import { ToolError } from "../errors.ts";
import type { ToolTarget } from "../mcp.ts";
import type { Server as MailServerAddress } from "./address.ts";
import { checkedAddress, MAIL_DEADLINE_MS, mailReason, type MailServerOptions } from "./net.ts";

/** A built message and who it goes to, as nodemailer's stream transport gives them. */
export type Built = { raw: Buffer; envelope: { from: string; to: string[] } };

/** A message built as nodemailer would send it, without sending it. An address nodemailer would leave out refuses the whole message. */
export async function compose(message: Parameters<ReturnType<typeof createTransport>["sendMail"]>[0]): Promise<Built> {
  const refuse = (addresses: unknown[]) => new ToolError("tools.fail.mailBadAddress", { addresses: addresses.map(String).join(", ").slice(0, 200) });
  const built = await createTransport({ streamTransport: true, buffer: true }) // NOSONAR: builds the message in memory, connects to nothing
    .sendMail(message)
    // Every address refused: nodemailer throws, with the same list.
    .catch((error: unknown) => {
      const { rejected } = error as { rejected?: unknown[] };
      throw rejected?.length ? refuse(rejected) : error;
    });
  if (built.rejected?.length) throw refuse(built.rejected);
  // Its sender is always set: every message here has a From.
  return { raw: built.message as Buffer, envelope: built.envelope as Built["envelope"] };
}

/** A failure as Dispand says it, from nodemailer's codes: never the server's own words. */
export function smtpReason(error: unknown, host: string): ToolError {
  if (error instanceof ToolError) return error;
  const e = (error ?? {}) as { code?: string; originalCode?: string; command?: string };
  if (e.code === "EAUTH") return new ToolError("tools.fail.mailSignIn", { host });
  // Every recipient refused (a refused sender is not that).
  if (e.code === "EENVELOPE" && e.command === "RCPT TO") return new ToolError("tools.fail.mailNoRecipient");
  // A certificate refused keeps its TLS code as `originalCode`; a STARTTLS refused is ETLS.
  const reason = mailReason({ code: e.originalCode }, host);
  if (reason.say.key !== "tools.fail.unreachable") return reason;
  if (e.code === "ETLS") return new ToolError("tools.fail.mailNoTls", { host });
  return mailReason({ code: e.code }, host);
}

/**
 * Sends one built message through the mailbox's SMTP server: to the checked IP, the certificate
 * checked against the host name, TLS from the start on 465 and STARTTLS required on 587, so the
 * password never goes out in the clear.
 */
/** Returns the recipients the server refused while taking the message for the others. */
export async function sendSmtp(
  server: MailServerAddress,
  target: ToolTarget,
  options: MailServerOptions,
  signal: AbortSignal,
  built: Built,
): Promise<string[]> {
  const ip = await checkedAddress(server.host, options, target.publicOnly);
  // A lookup that outlived the call's deadline sends nothing.
  if (signal.aborted) throw new ToolError("tools.fail.timeout", { host: server.host });
  // The install's own way there, if it has one: a byte stream to the checked IP, over which TLS runs as on a direct connection.
  const connection = options.openSmtp
    ? await options.openSmtp({ host: server.host, ip, port: server.port }, signal).catch(() => {
        // The opener's own failure (its relay's certificate included) is not the mail server's: it was never reached.
        throw new ToolError(signal.aborted ? "tools.fail.timeout" : "tools.fail.unreachable", { host: server.host });
      })
    : undefined;
  const transport = createTransport({
    ...(connection ? { connection } : {}),
    host: ip,
    port: options.ports?.[server.port] ?? server.port,
    secure: server.port === 465,
    requireTLS: server.port !== 465,
    auth: { user: target.headers.user ?? "", pass: target.headers.password ?? "" },
    tls: { servername: server.host, minVersion: "TLSv1.2", rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) },
    connectionTimeout: MAIL_DEADLINE_MS,
    greetingTimeout: MAIL_DEADLINE_MS,
    socketTimeout: MAIL_DEADLINE_MS,
    logger: false,
  });
  try {
    // The signal closes the connection in flight, however far the exchange has gone.
    const info = await transport.sendMail({ envelope: built.envelope, raw: built.raw, signal });
    return info.rejected.map(String);
  } catch (error) {
    if (signal.aborted) throw new ToolError("tools.fail.timeout", { host: server.host });
    const reason = smtpReason(error, server.host);
    // Over a given connection nodemailer runs 465's TLS as an upgrade, so a close there reads as a refused STARTTLS.
    throw connection && server.port === 465 && reason.say.key === "tools.fail.mailNoTls"
      ? new ToolError("tools.fail.unreachable", { host: server.host })
      : reason;
  } finally {
    transport.close();
    connection?.destroy();
  }
}
