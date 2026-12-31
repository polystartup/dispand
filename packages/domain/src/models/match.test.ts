import { expect, test } from "vitest";
import { type HarnessFacts, matches, mayMatch, ModelRule } from "./match.ts";

// The editor's example workspace: Codex on xyz and Claude Code on studio carry her enrolled subscription (studio is
// busy), Codex on laptop has no enrollment of hers, and each provider has a cloud harness with a key.
const base = { bypass: false, model: null, online: true, free: true, key: false, held: false, loginHeld: false, enrollment: null } as const;
const harnesses: HarnessFacts[] = [
  { ...base, id: "h_xyz", name: "xyz", kind: "codex", enrollment: "ok" },
  { ...base, id: "h_studio", name: "studio", kind: "claude-code", enrollment: "ok", free: false },
  { ...base, id: "h_laptop", name: "laptop", kind: "codex" },
  { ...base, id: "h_oai", name: "OpenAI API", kind: "openai", key: true, model: "gpt-6.2-sol" },
  { ...base, id: "h_ant", name: "Anthropic API", kind: "anthropic", key: true, model: "claude-sonnet-5-5" },
];
const rule = (r: object) => ModelRule.parse({ v: 1, ...r });
const rows = (r: object, hs = harnesses) => matches(rule(r), hs).map((c) => [c.harnessId, c.model, c.billing, c.blocked ?? "ok"]);

test("Frontier: her subscriptions first, then the keys, each within the budget", () => {
  expect(rows({ class: ["frontier"] })).toEqual([
    ["h_xyz", "gpt-6.3-astra", "user", "ok"],
    ["h_studio", "claude-fable-5-2", "user", "busy"],
    ["h_studio", "claude-mythos-5-2", "user", "busy"],
    ["h_oai", "gpt-6.3-astra", "workspace", "ok"],
    ["h_ant", "claude-fable-5-2", "workspace", "ok"],
    ["h_ant", "claude-mythos-5-2", "workspace", "ok"],
  ]);
});

test("Frontier · Anthropic, and Frontier or Premium · Anthropic", () => {
  expect(rows({ class: ["frontier"], provider: ["anthropic"] }).map((r) => r[1])).toEqual([
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "claude-fable-5-2",
    "claude-mythos-5-2",
  ]);
  expect(new Set(rows({ class: ["frontier", "premium"], provider: ["anthropic"] }).map((r) => r[1]))).toEqual(
    new Set(["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-6"]),
  );
});

test("Economy · User subscription: only her own enrollments, never a key", () => {
  expect(rows({ class: ["economy"], billing: ["user"] })).toEqual([["h_xyz", "gpt-6.1-terra", "user", "ok"]]);
});

test("a person's own Private key is billed as theirs: Workspace API never takes it, their own or both do, as theirs", () => {
  const own: HarnessFacts[] = [{ ...base, id: "h_mine", name: "Mine", kind: "anthropic", key: true, keyPayer: "user", model: "claude-sonnet-5-5" }];
  expect(rows({ provider: ["anthropic"], billing: ["workspace"] }, own)).toEqual([]);
  for (const billing of [["user"], ["user", "workspace"], []])
    expect(new Set(rows({ provider: ["anthropic"], billing }, own).map((r) => r[2])), billing.join()).toEqual(new Set(["user"]));
});

test("her subscription goes before her own Private key, even when the key's harness sorts first", () => {
  const both: HarnessFacts[] = [
    { ...base, id: "h_mine", name: "A key", kind: "anthropic", key: true, keyPayer: "user", model: "claude-fable-5-2" },
    { ...base, id: "h_sub", name: "B subscription", kind: "claude-code", enrollment: "ok" },
  ];
  expect(rows({ class: ["frontier"], billing: ["user"] }, both).map((r) => r[0])).toEqual(["h_sub", "h_sub", "h_mine", "h_mine"]);
});

test("Harness · xyz: its default first, then the models of its provider", () => {
  const r = rows({ harness: ["h_xyz"] });
  expect(r[0]).toEqual(["h_xyz", null, "user", "ok"]);
  expect(r.slice(1).map((x) => x[1])).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
});

test("each blocker is told, and a key held by a budget never blocks her subscription", () => {
  const blocked = harnesses.map((h) => ({ ...h, held: true }));
  expect(rows({ class: ["economy"] }, blocked)).toEqual([
    ["h_xyz", "gpt-6.1-terra", "user", "ok"],
    ["h_oai", "gpt-6.1-terra", "workspace", "budget"],
  ]);
  const signIn = harnesses.map((h) => (h.id === "h_xyz" ? { ...h, enrollment: "signIn" as const } : h.id === "h_oai" ? { ...h, online: false } : h));
  expect(rows({ class: ["economy"] }, signIn)).toEqual([
    ["h_xyz", "gpt-6.1-terra", "user", "signIn"],
    ["h_oai", "gpt-6.1-terra", "workspace", "offline"],
  ]);
});

test("an OpenAI-compatible endpoint or a harness that skips approvals matches only when named", () => {
  const more: HarnessFacts[] = [
    ...harnesses,
    { ...base, id: "h_gw", name: "Gateway", kind: "openai-compatible", key: true, model: "anthropic/claude-opus-5-5" },
    { ...base, id: "h_yolo", name: "yolo", kind: "codex", key: true, bypass: true },
  ];
  expect(rows({ billing: ["workspace"] }, more).some((r) => r[0] === "h_gw" || r[0] === "h_yolo")).toBe(false);
  expect(rows({ harness: ["h_gw"] }, more)).toEqual([["h_gw", "anthropic/claude-opus-5-5", "workspace", "ok"]]);
  // With no key, and with a model id that is a catalog's, it is still the workspace's and still has no class.
  const keyless = more.map((h) => (h.id === "h_gw" ? { ...h, key: false, model: "gpt-6.3-astra" } : h));
  expect(rows({ harness: ["h_gw"] }, keyless)).toEqual([["h_gw", "gpt-6.3-astra", "workspace", "ok"]]);
  expect(rows({ harness: ["h_gw"], class: ["frontier"] }, keyless)).toEqual([]);
  expect(rows({ harness: ["h_yolo"], class: ["lightweight"] }, more)).toEqual([["h_yolo", "gpt-6-luna", "workspace", "ok"]]);
});

test("a rule with no tag, or of a version this server doesn't know, is refused", () => {
  expect(ModelRule.safeParse({ v: 1 }).success).toBe(false);
  expect(ModelRule.safeParse({ v: 2, class: ["frontier"] }).success).toBe(false);
  expect(ModelRule.safeParse({ v: 1, class: ["mega"] }).success).toBe(false);
});

test("a budget holds each model as its endpoint charges for it, not as it charges for the harness's default", () => {
  // The default is paid and one tagged model is free: a spent budget holds the default, never the free one.
  const oai = { ...harnesses[3]!, held: true, freeModels: ["gpt-6.1-terra"] };
  expect(rows({ harness: ["h_oai"] }, [oai])).toEqual([
    ["h_oai", "gpt-6.2-sol", "workspace", "budget"],
    ["h_oai", "gpt-6.3-astra", "workspace", "budget"],
    ["h_oai", "gpt-6.1-terra", "workspace", "ok"],
    ["h_oai", "gpt-6-luna", "workspace", "budget"],
  ]);
  // The default is free and the others paid: only the default goes.
  expect(rows({ harness: ["h_oai"] }, [{ ...oai, freeModels: ["gpt-6.2-sol"] }]).filter((r) => r[3] === "ok")).toEqual([
    ["h_oai", "gpt-6.2-sol", "workspace", "ok"],
  ]);
});

test("a rule only for subscriptions may run on a CLI alone: an API harness is never one", () => {
  const any = rule({ class: ["frontier"] });
  const own = rule({ class: ["frontier"], billing: ["user"] });
  expect(harnesses.some((h) => h.kind === "openai" && mayMatch(any, h))).toBe(true);
  expect(harnesses.filter((h) => mayMatch(own, h)).map((h) => h.id)).toEqual(
    harnesses.filter((h) => (h.kind === "claude-code" || h.kind === "codex") && mayMatch(any, h)).map((h) => h.id),
  );
});

test("a rule that names an effort level never runs on an OpenAI-compatible endpoint, named or not", () => {
  const gw: HarnessFacts = { ...base, id: "h_gw", name: "Gateway", kind: "openai-compatible", key: true, model: "m" };
  expect(mayMatch(rule({ harness: ["h_gw", "h_oai"] }), gw)).toBe(true);
  expect(mayMatch(rule({ harness: ["h_gw", "h_oai"], effort: "high" }), gw)).toBe(false);
  expect(rows({ harness: ["h_gw", "h_oai"], effort: "high" }, [...harnesses, gw]).map((r) => r[0])).not.toContain("h_gw");
});
