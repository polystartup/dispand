import { BlockList } from "node:net";
import { expect, test } from "vitest";
import { createMcpConnector } from "../mcp.ts";
import { imapServer } from "./imap.ts";
import { checkedAddress } from "./net.ts";

const answers = (...ips: string[]) => ({ blocked: new BlockList(), lookup: async () => ips });

test("a mailbox that must be public: a name with any address on a private network is refused, public ones and the rest pass", async () => {
  for (const ip of ["10.1.2.3", "172.20.0.4", "192.168.1.20", "100.64.0.9", "fd00::5", "::ffff:192.168.1.20", "64:ff9b::a01:203", "64:ff9b:1::5"])
    await expect(checkedAddress("mail.example", answers("203.0.113.7", ip), true)).rejects.toMatchObject({ say: { key: "tools.fail.mailPrivateNetwork" } });
  expect(await checkedAddress("mail.example", answers("203.0.113.7"), true)).toBe("203.0.113.7");
  // Without the rule, only Dispand's own addresses are refused.
  expect(await checkedAddress("mail.example", answers("192.168.1.20"))).toBe("192.168.1.20");
});

test("the IMAP connector applies the rule the target carries, before any connection", async () => {
  const tools = createMcpConnector({ inProcess: [imapServer(answers("192.168.1.20"))] });
  const target = {
    url: "mail+imap://mail.example:993?smtp=mail.example:465",
    transport: "streamable-http" as const,
    headers: { user: "u", password: "p" },
    catalogId: "imap",
  };
  await expect(tools.listActions({ ...target, publicOnly: true })).rejects.toMatchObject({
    say: { key: "tools.fail.mailPrivateNetwork" },
  });
});
