import { expect, test } from "vitest";
import { eventName, stripeEventId, verifySignature, type SignatureHeaders } from "./signatures.ts";

const none: SignatureHeaders = { github: null, githubEvent: null, stripe: null, hmac: null };
const now = new Date(1798765432 * 1000);

test("signatures › GitHub: the example of its docs (Validating webhook deliveries)", () => {
  const raw = Buffer.from("Hello, World!");
  const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
  expect(verifySignature("github", "It's a Secret to Everybody", raw, { ...none, github: header }, now)).toBe(true);
  expect(verifySignature("github", "another secret", raw, { ...none, github: header }, now)).toBe(false);
  expect(verifySignature("github", "It's a Secret to Everybody", Buffer.from("Hello, World?"), { ...none, github: header }, now)).toBe(false);
  // Only its own header counts, in its own scheme, whole.
  expect(verifySignature("github", "It's a Secret to Everybody", raw, { ...none, hmac: header }, now)).toBe(false);
  expect(verifySignature("github", "It's a Secret to Everybody", raw, { ...none, github: header.replace("sha256", "sha1") }, now)).toBe(false);
  expect(verifySignature("github", "It's a Secret to Everybody", raw, { ...none, github: header.slice(0, -2) }, now)).toBe(false);
  expect(verifySignature("github", "It's a Secret to Everybody", raw, none, now)).toBe(false);
});

test("signatures › generic HMAC: RFC 4231 test case 2, in X-Signature", () => {
  const raw = Buffer.from("what do ya want for nothing?");
  const header = "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843";
  expect(verifySignature("hmac", "Jefe", raw, { ...none, hmac: header }, now)).toBe(true);
  expect(verifySignature("hmac", "Jefe", raw, { ...none, hmac: "sha256=zz" }, now)).toBe(false);
  expect(verifySignature("hmac", "Jefe", raw, { ...none, github: header }, now)).toBe(false);
});

test("signatures › Stripe: any v1 of `<t>.<body>`, other schemes ignored, t within five minutes", () => {
  // Stripe's docs publish the header's shape (t, several v1, a test-only v0) but no full example: this one was computed
  // with `openssl dgst -sha256 -hmac whsec_test_secret` over `1798765432.<body>`.
  const raw = Buffer.from('{"id":"evt_test_1","type":"invoice.paid"}');
  const good = "bc8c9e3ca61ef56f35dca679f1e7ad22a1023acba52b263701d3d93c36928b15";
  const other = "6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39";
  const header = (t: number, ...v: string[]) => ({ ...none, stripe: [`t=${t}`, ...v].join(",") });
  const at = 1798765432;
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at, `v1=${other}`, `v1=${good}`, `v0=${other}`), now)).toBe(true);
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at, `v0=${good}`), now)).toBe(false);
  expect(verifySignature("stripe", "whsec_other", raw, header(at, `v1=${good}`), now)).toBe(false);
  // Signed for another time: the signature no longer matches.
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at + 1, `v1=${good}`), now)).toBe(false);
  // Too old or too far ahead, even well signed.
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at, `v1=${good}`), new Date((at + 301) * 1000))).toBe(false);
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at, `v1=${good}`), new Date((at - 301) * 1000))).toBe(false);
  expect(verifySignature("stripe", "whsec_test_secret", raw, header(at, `v1=${good}`), new Date((at + 300) * 1000))).toBe(true);
  // Two times, or none: refused.
  expect(verifySignature("stripe", "whsec_test_secret", raw, { ...none, stripe: `t=${at},t=${at},v1=${good}` }, now)).toBe(false);
  expect(verifySignature("stripe", "whsec_test_secret", raw, { ...none, stripe: `v1=${good}` }, now)).toBe(false);
});

test("signatures › a Stripe event's id, or none", () => {
  expect(stripeEventId('{"id":"evt_1"}')).toBe("evt_1");
  expect(stripeEventId('{"id":1}')).toBeNull();
  expect(stripeEventId("not json")).toBeNull();
  expect(stripeEventId("null")).toBeNull();
});

test("signatures › an event's name, per preset: GitHub's header, Stripe's type; none from HMAC or no check, nor of another shape", () => {
  const body = '{"type":"invoice.paid"}';
  const headers = { ...none, githubEvent: "pull_request" };
  expect(eventName("github", headers, body)).toBe("pull_request");
  expect(eventName("stripe", headers, body)).toBe("invoice.paid");
  expect(eventName("hmac", headers, body)).toBeNull();
  expect(eventName(null, headers, body)).toBeNull();
  expect(eventName("github", none, body)).toBeNull();
  for (const [name, read] of [
    ["a".repeat(100), true],
    ["a".repeat(101), false],
    ["", false],
    ["two words", false],
    ["issues\n", false],
  ] as const)
    expect(eventName("github", { ...none, githubEvent: name }, "{}"), JSON.stringify(name)).toBe(read ? name : null);
  for (const other of ['{"type":1}', '{"data":{"type":"invoice.paid"}}', "null", "[]", "not json"]) expect(eventName("stripe", none, other), other).toBeNull();
});
