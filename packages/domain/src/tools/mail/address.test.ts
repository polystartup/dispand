import { expect, test } from "vitest";
import { headerAad, splitSecretUrl } from "../store.ts";
import { knownServers, mailTool, mailUrl, parseMailUrl } from "./address.ts";

test("a known provider's servers come from its domain, the address is the user and the name", () => {
  expect(mailTool({ address: "Sam@iCloud.com ", password: "app.pass" })).toEqual({
    url: "mail+imap://imap.mail.me.com:993?smtp=smtp.mail.me.com:587",
    name: "Sam@iCloud.com",
    user: "Sam@iCloud.com",
    password: "app.pass",
    provider: "iCloud",
  });
});

test("the servers shown for an address are its provider's, and none for a domain Dispand doesn't know", () => {
  expect(knownServers(" Sam@iCloud.com ")).toMatchObject({
    domain: "icloud.com",
    imap: { host: "imap.mail.me.com", port: 993 },
    smtp: { host: "smtp.mail.me.com", port: 587 },
  });
  for (const unknown of ["sam@example-firm.invalid", "not an address", ""]) expect(knownServers(unknown)).toBeUndefined();
});

test("servers entered win, with a user name of their own", () => {
  expect(
    mailTool({
      address: "a@example-firm.test",
      password: "p",
      user: "a.b",
      imapHost: "Mail.Example-Firm.test.",
      imapPort: "143",
      smtpHost: "smtp.example-firm.test",
      smtpPort: "465",
    }),
  ).toMatchObject({ url: "mail+imap://mail.example-firm.test:143?smtp=smtp.example-firm.test:465", user: "a.b" });
});

test.each([
  [{ address: "not an address" }, { key: "tools.mail.address" }],
  [{ address: "a@outlook.com" }, { key: "tools.mail.useMicrosoft" }],
  [{ address: "a@hotmail.fr" }, { key: "tools.mail.useMicrosoft" }],
  [{ address: "a@example-firm.test" }, { key: "tools.mail.servers", values: { domain: "example-firm.test" } }],
  // Ports other than 993 or 143 (IMAP), 465 or 587 (SMTP) are refused at save.
  [{ address: "a@x.test", imapHost: "imap.x.test", imapPort: "110", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.port" }],
  [{ address: "a@x.test", imapHost: "imap.x.test", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "25" }, { key: "tools.mail.port" }],
  [{ address: "a@x.test", imapHost: "imap.x.test", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "2525" }, { key: "tools.mail.port" }],
  // A name only: an IP literal, or anything with a path, a user or a port of its own, isn't one.
  [{ address: "a@x.test", imapHost: "127.0.0.1", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.host" }],
  [{ address: "a@x.test", imapHost: "[::1]", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.host" }],
  [{ address: "a@x.test", imapHost: "u@imap.x.test", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.host" }],
  [{ address: "a@x.test", imapHost: "imap.x.test:25", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.host" }],
  [{ address: "a@x.test", imapHost: "imap.x.test/x", imapPort: "993", smtpHost: "smtp.x.test", smtpPort: "465" }, { key: "tools.mail.host" }],
])("%o is refused", (settings, problem) => {
  expect(mailTool(settings)).toEqual(problem);
});

test("only an address exactly as Dispand writes it is a mailbox's", () => {
  const address = { imap: { host: "imap.x.test", port: 993 }, smtp: { host: "smtp.x.test", port: 587 } };
  expect(parseMailUrl(mailUrl(address))).toEqual(address);
  for (const url of [
    "mail+imap://imap.x.test:994?smtp=smtp.x.test:587",
    "mail+imap://imap.x.test:993?smtp=smtp.x.test:25",
    "mail+imap://imap.x.test?smtp=smtp.x.test:587",
    "mail+imap://IMAP.x.test:993?smtp=smtp.x.test:587",
    "mail+imap://u:p@imap.x.test:993?smtp=smtp.x.test:587",
    "mail+imap://imap.x.test:993/x?smtp=smtp.x.test:587",
    "mail+imap://imap.x.test:993?smtp=smtp.x.test:587&x=1",
    "mail+imap://127.0.0.1:993?smtp=smtp.x.test:587",
    "https://imap.x.test:993?smtp=smtp.x.test:587",
  ])
    expect(parseMailUrl(url), url).toBeNull();
});

test("its settings are sealed to the whole address, both servers: any other mailbox address can't open them", () => {
  const url = "mail+imap://imap.x.test:993?smtp=smtp.x.test:587";
  expect(splitSecretUrl(url)).toEqual({ url });
  const aad = headerAad("tool_1", "password", url);
  for (const other of [
    "mail+imap://imap.evil.test:993?smtp=smtp.x.test:587",
    "mail+imap://imap.x.test:993?smtp=smtp.evil.test:587",
    "mail+imap://imap.x.test:143?smtp=smtp.x.test:587",
  ])
    expect(headerAad("tool_1", "password", other)).not.toBe(aad);
});
