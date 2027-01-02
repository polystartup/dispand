import { BlockList } from "node:net";
import { PUBLIC_ONLY } from "@dispand/runner-protocol/public-only";
import { expect, test } from "vitest";
import { createMcpConnector } from "../mcp.ts";
import { imapServer } from "./imap.ts";
import { checkedAddress } from "./net.ts";

const answers = (...ips: string[]) => ({ blocked: new BlockList(), lookup: async () => ips });
const PUBLIC = "93.184.215.14";
/** The first address of each range a public-only route refuses, and the first IPv4 one written as an IPv4-mapped IPv6 address. */
const NOT_PUBLIC = [...PUBLIC_ONLY.map(([net]) => net), `::ffff:${PUBLIC_ONLY[0]![0]}`];
/** Addresses inside ranges a mailbox must never reach, written out so a range dropped from the list still fails here. */
const INSIDE = ["100.64.0.9", "198.18.0.5", "203.0.113.7", "224.0.0.1", "fd00::5", "64:ff9b::a01:203", "64:ff9b:1::5", "fe80::1", "2001:db8::1"];

test("a mailbox that must be public: a name with any address outside the public internet is refused, public ones pass", async () => {
  for (const ip of [...NOT_PUBLIC, ...INSIDE])
    await expect(checkedAddress("mail.example", answers(PUBLIC, ip), true), ip).rejects.toMatchObject({ say: { key: "tools.fail.mailPrivateNetwork" } });
  expect(await checkedAddress("mail.example", answers(PUBLIC), true)).toBe(PUBLIC);
  // Without the rule, only Dispand's own addresses are refused.
  expect(await checkedAddress("mail.example", answers(NOT_PUBLIC[0]!))).toBe(NOT_PUBLIC[0]);
});

test("the IMAP connector applies the rule the target carries, before any connection", async () => {
  const APP_CODE = "p"; // invented
  const tools = createMcpConnector({ inProcess: [imapServer(answers(NOT_PUBLIC[0]!))] });
  const target = {
    url: "mail+imap://mail.example:993?smtp=mail.example:465",
    transport: "streamable-http" as const,
    headers: { user: "u", password: APP_CODE },
    catalogId: "imap",
  };
  await expect(tools.listActions({ ...target, publicOnly: true })).rejects.toMatchObject({
    say: { key: "tools.fail.mailPrivateNetwork" },
  });
});
