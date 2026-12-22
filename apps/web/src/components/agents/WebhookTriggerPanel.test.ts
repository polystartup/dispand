import { expect, test } from "vitest";
import { privateHost } from "./WebhookTriggerPanel.tsx";

test("an address only a network reaches is private; a public name or address isn't", () => {
  for (const host of ["localhost", "dispand.local", "box.lan", "nas", "10.0.0.5", "192.168.1.2", "172.20.0.1", "[::1]", "fd00::1", "127.0.0.1"])
    expect(privateHost(host)).toBe(true);
  for (const host of ["dispand.example.com", "203.0.113.7", "172.32.0.1", "[2001:db8::1]"]) expect(privateHost(host)).toBe(false);
});
