import { expect, test } from "vitest";
import { standardKey } from "./model.ts";
import { eventName, repeatKey, stripeEventId, verifySignature, type SignatureHeaders } from "./signatures.ts";

const none: SignatureHeaders = {
  github: null,
  githubEvent: null,
  stripe: null,
  hmac: null,
  standard: null,
  standardId: null,
  standardTimestamp: null,
};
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

// The example the reference libraries share (standard-webhooks/standard-webhooks, `TestWebhookSign` in
// libraries/go/webhook_test.go and `test_sign_function` in libraries/python/tests/test_webhooks.py).
const standard = {
  secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  raw: Buffer.from('{"test": 2432232314}'),
  at: 1614265330,
  good: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};
const standardHeaders = (signature: string | null, over: Partial<SignatureHeaders> = {}): SignatureHeaders => ({
  ...none,
  standard: signature,
  standardId: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  standardTimestamp: String(standard.at),
  ...over,
});
const verifyStandard = (headers: SignatureHeaders, { secret = standard.secret, raw = standard.raw, at = standard.at } = {}) =>
  verifySignature("standard", secret, raw, headers, new Date(at * 1000));

test("signatures › Standard Webhooks: the example of its reference libraries, the secret with or without whsec_", () => {
  expect(verifyStandard(standardHeaders(standard.good))).toBe(true);
  expect(verifyStandard(standardHeaders(standard.good), { secret: standard.secret.slice("whsec_".length) })).toBe(true);
  expect(verifyStandard(standardHeaders(standard.good), { secret: "whsec_AfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" })).toBe(false);
  // One byte of the body, or another id or time than the signed ones.
  expect(verifyStandard(standardHeaders(standard.good), { raw: Buffer.from('{"test": 2432232315}') })).toBe(false);
  expect(verifyStandard(standardHeaders(standard.good, { standardId: "msg_other" }))).toBe(false);
  expect(verifyStandard(standardHeaders(standard.good, { standardTimestamp: String(standard.at + 1) }))).toBe(false);
});

test("signatures › Standard Webhooks: any v1 entry may match, other versions ignored", () => {
  const other = "v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=";
  const v2a = standard.good.replace("v1,", "v2a,");
  expect(verifyStandard(standardHeaders(`${other} ${v2a} ${standard.good}`))).toBe(true);
  expect(verifyStandard(standardHeaders(v2a))).toBe(false);
  expect(verifyStandard(standardHeaders(other))).toBe(false);
  for (const shape of ["", "v1", "v1,", standard.good.slice(3), standard.good.slice(0, -1), `${standard.good},x`, standard.good.replace(",", "=")])
    expect(verifyStandard(standardHeaders(shape)), shape).toBe(false);
});

test("signatures › Standard Webhooks: the timestamp within five minutes, and no header missing", () => {
  for (const [off, valid] of [
    [300, true],
    [-300, true],
    [301, false],
    [-301, false],
  ] as const)
    expect(verifyStandard(standardHeaders(standard.good), { at: standard.at + off }), String(off)).toBe(valid);
  expect(verifyStandard(standardHeaders(null))).toBe(false);
  expect(verifyStandard(standardHeaders(standard.good, { standardId: null }))).toBe(false);
  for (const standardTimestamp of [null, "", "soon", `${standard.at}.0`])
    expect(verifyStandard(standardHeaders(standard.good, { standardTimestamp }))).toBe(false);
});

test("signatures › a Standard Webhooks secret is base64 of 24 to 64 bytes, after an optional whsec_", () => {
  const of = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64");
  expect(standardKey(of(24))).toEqual(new Uint8Array(24).fill(7));
  expect(standardKey(`whsec_${of(64)}`)).toHaveLength(64);
  // Padding left out, as some senders show it.
  expect(standardKey(of(32).replace("=", ""))).toHaveLength(32);
  for (const bad of ["", "whsec_", of(23), of(65), "whsec_not a secret, sorry_-_-_-_-_-_-", `whsec_whsec_${of(24)}`, `whsk_${of(24)}`])
    expect(standardKey(bad), bad).toBeNull();
});

test("signatures › a Standard Webhooks repeat key is its webhook-id, at most 200 characters", () => {
  const of = (standardId: string | null) => repeatKey("standard", { ...none, standardId }, '{"id":"evt_1"}', "idempotency");
  expect(of("msg_1")).toBe("msg_1");
  expect(of("m".repeat(200))).toBe("m".repeat(200));
  expect(of("m".repeat(201))).toBeNull();
});

test("signatures › a Stripe event's id, or none", () => {
  expect(stripeEventId('{"id":"evt_1"}')).toBe("evt_1");
  expect(stripeEventId('{"id":1}')).toBeNull();
  expect(stripeEventId("not json")).toBeNull();
  expect(stripeEventId("null")).toBeNull();
});

test("signatures › an event's name, per preset: GitHub's header, Stripe's and Standard Webhooks' type; none from HMAC or no check, nor of another shape", () => {
  const body = '{"type":"invoice.paid"}';
  const headers = { ...none, githubEvent: "pull_request" };
  expect(eventName("github", headers, body)).toBe("pull_request");
  expect(eventName("stripe", headers, body)).toBe("invoice.paid");
  expect(eventName("standard", headers, body)).toBe("invoice.paid");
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
