/**
 * A mailbox reached by IMAP (and SMTP for sending), as a tool's reserved address:
 * `mail+imap://<imap host>:<port>?smtp=<smtp host>:<port>`. Built here from what the person
 * entered, never from a URL's `origin` (a non-special scheme has none).
 */

export const MAIL_SCHEME = "mail+imap:";
/** The catalog entry whose tools are mailboxes at such an address. */
export const IMAP_ENTRY = "imap";
export const IMAP_PORTS = [993, 143] as const;
export const SMTP_PORTS = [465, 587] as const;

export type Server = { host: string; port: number };
export type MailAddress = { imap: Server; smtp: Server };

/** A DNS name: letters, digits and hyphens in labels of at most 63, 253 in all. No IP literal: the certificate is checked against the name. */
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const EMAIL = /^[^\s@]{1,64}@([^\s@]{1,253})$/;

const imap = (host: string, port = 993): Server => ({ host, port });
const smtp = (host: string, port: number): Server => ({ host, port });

/** Providers whose servers Dispand knows, by the address's domain. */
const PROVIDERS: Record<string, { name: string; imap: Server; smtp: Server }> = {};
const provider = (name: string, domains: string[], servers: { imap: Server; smtp: Server }) => {
  for (const domain of domains) PROVIDERS[domain] = { name, ...servers };
};
provider("Gmail", ["gmail.com", "googlemail.com"], { imap: imap("imap.gmail.com"), smtp: smtp("smtp.gmail.com", 465) });
provider("iCloud", ["icloud.com", "me.com", "mac.com"], { imap: imap("imap.mail.me.com"), smtp: smtp("smtp.mail.me.com", 587) });
provider("Yahoo", ["yahoo.com", "yahoo.fr", "yahoo.co.uk", "ymail.com"], { imap: imap("imap.mail.yahoo.com"), smtp: smtp("smtp.mail.yahoo.com", 465) });
provider("AOL", ["aol.com"], { imap: imap("imap.aol.com"), smtp: smtp("smtp.aol.com", 465) });
provider("Fastmail", ["fastmail.com", "fastmail.fm"], { imap: imap("imap.fastmail.com"), smtp: smtp("smtp.fastmail.com", 465) });
provider("GMX", ["gmx.com", "gmx.net", "gmx.de", "gmx.fr"], { imap: imap("imap.gmx.net"), smtp: smtp("mail.gmx.net", 465) });
provider("WEB.DE", ["web.de"], { imap: imap("imap.web.de"), smtp: smtp("smtp.web.de", 587) });
provider("Orange", ["orange.fr", "wanadoo.fr"], { imap: imap("imap.orange.fr"), smtp: smtp("smtp.orange.fr", 465) });
provider("Free", ["free.fr"], { imap: imap("imap.free.fr"), smtp: smtp("smtp.free.fr", 465) });
provider("La Poste", ["laposte.net"], { imap: imap("imap.laposte.net"), smtp: smtp("smtp.laposte.net", 465) });
provider("Zoho", ["zoho.com", "zohomail.com"], { imap: imap("imap.zoho.com"), smtp: smtp("smtp.zoho.com", 465) });

/** Their IMAP refuses passwords from other apps: these addresses sign in with Microsoft. */
const MICROSOFT = /^(?:outlook|hotmail|live|msn)\.[a-z.]+$/;

export type MailSettingsProblem =
  | { key: "tools.mail.address" }
  | { key: "tools.mail.useMicrosoft" }
  | { key: "tools.mail.servers"; values: { domain: string } }
  | { key: "tools.mail.host" }
  | { key: "tools.mail.port" };

/** What the person entered: an address and an app password, and for a domain Dispand doesn't know, the servers and a user name. */
export type MailSettings = {
  address?: string;
  password?: string;
  user?: string;
  imapHost?: string;
  imapPort?: string;
  smtpHost?: string;
  smtpPort?: string;
};

/** A server's host and port, checked: a DNS name and one of `ports`. */
function server(host: string | undefined, port: string | number | undefined, ports: readonly number[]): Server | MailSettingsProblem {
  const name = host?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (!HOST.test(name) || /^[\d.]+$/.test(name)) return { key: "tools.mail.host" };
  const number = Number(port);
  if (!ports.includes(number)) return { key: "tools.mail.port" };
  return { host: name, port: number };
}

const problem = (value: object): value is MailSettingsProblem => "key" in value;

/**
 * The tool's address, user and password from what was entered: the servers entered, or the
 * provider's. A problem names what to fix, with Dispand's own words.
 */
export function mailTool(settings: MailSettings): { url: string; name: string; user: string; password: string; provider?: string } | MailSettingsProblem {
  const address = settings.address?.trim() ?? "";
  const domain = EMAIL.exec(address)?.[1]?.toLowerCase();
  if (!domain) return { key: "tools.mail.address" };
  if (MICROSOFT.test(domain)) return { key: "tools.mail.useMicrosoft" };
  const known = PROVIDERS[domain];
  const entered = settings.imapHost?.trim() || settings.smtpHost?.trim();
  if (!known && !entered) return { key: "tools.mail.servers", values: { domain } };
  const imapServer = entered ? server(settings.imapHost, settings.imapPort, IMAP_PORTS) : known!.imap;
  if (problem(imapServer)) return imapServer;
  const smtpServer = entered ? server(settings.smtpHost, settings.smtpPort, SMTP_PORTS) : known!.smtp;
  if (problem(smtpServer)) return smtpServer;
  return {
    url: mailUrl({ imap: imapServer, smtp: smtpServer }),
    name: address,
    user: settings.user?.trim() || address,
    password: settings.password ?? "",
    ...(known && !entered ? { provider: known.name } : {}),
  };
}

/** The servers Dispand knows for an address's domain, if any: shown before connecting. */
export function knownServers(address: string): { name: string; domain: string; imap: Server; smtp: Server } | undefined {
  const domain = EMAIL.exec(address.trim())?.[1]?.toLowerCase();
  const known = domain ? PROVIDERS[domain] : undefined;
  return known && domain ? { ...known, domain } : undefined;
}

export const mailUrl = ({ imap, smtp }: MailAddress) => `mail+imap://${imap.host}:${imap.port}?smtp=${smtp.host}:${smtp.port}`;

/** The servers of a reserved address, only when it is exactly as `mailUrl` writes it: any other spelling is no mail address. */
export function parseMailUrl(url: string): MailAddress | null {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== MAIL_SCHEME) return null;
  const [smtpHost, smtpPort] = (parsed.searchParams.get("smtp") ?? "").split(":");
  const imapServer = server(parsed.hostname, parsed.port, IMAP_PORTS);
  const smtpServer = server(smtpHost, smtpPort, SMTP_PORTS);
  if (problem(imapServer) || problem(smtpServer)) return null;
  const address = { imap: imapServer, smtp: smtpServer };
  return mailUrl(address) === url ? address : null;
}
