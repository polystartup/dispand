// @module-tag long-running
import { expect, test } from "vitest";
import { heldBytes } from "./checks.ts";
import { memoryArchive } from "./entries.ts";
import { holdsSecrets, INSTALL_KINDS, type InstallKind, KINDS, recordsEntry } from "./format.ts";
import { readArchive } from "./read.ts";
import { repairsOf } from "./repairs.ts";
import {
  DATA,
  forged,
  type Forged,
  HASH,
  hashOf,
  history,
  MARK,
  put,
  readBack,
  readHistory,
  readModel,
  refusal,
  setup,
  T,
  withHistory,
} from "./test-fixture.ts";
import { all, decode, editManifest, forge, forgeRecord, manifestOf, problems } from "./test-support.ts";

test("what an install ties to its people and its address reads back as written, every kind of it", async () => {
  const archive = await withHistory();
  const read = await readHistory(archive);
  for (const kind of INSTALL_KINDS) {
    expect(history()[kind].length, kind).toBeGreaterThan(0);
    expect(read[kind], kind).toEqual(history()[kind]);
  }
});

test("the manifest names the address of the install, which the product serves over http or https", async () => {
  const archive = await withHistory();
  expect(manifestOf(archive)).toMatchObject({ address: DATA.address });
  expect((await readModel(archive)).address).toBe(DATA.address);
  // As it is set there: an importer compares what it makes of it.
  for (const address of ["http://localhost:3000", "https://dispand.example.com/", "HTTPS://Dispand.example.com"])
    expect((await readModel(await withHistory({ address } as object))).address).toBe(address);
  for (const address of [undefined, "", "dispand.example.com", "file:///etc", `https://${"x".repeat(2000)}`]) {
    const forgedOne = await withHistory();
    editManifest(forgedOne, (m) => Object.assign(m, { address }));
    expect((await problems(forgedOne)).map((p) => p.values?.at)).toEqual(["address"]);
    // The writer says so before it writes anything.
    const out = memoryArchive();
    await expect(withHistory({ address } as object, out)).rejects.toMatchObject({ say: { values: { record: "address" } } });
    expect(out.bytes.size).toBe(0);
  }
});

test("an archive without the notifications' key pair is read, and says of each browser that its person turns them on again", async () => {
  const pushSubscriptions = [1, 2].map((n) => ({ ...history().pushSubscriptions[0]!, id: `pb${n}`, endpoint: `https://push.example.com/${n}` }));
  const said = async (over: object) => {
    const read = await readArchive(await withHistory(over));
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    expect(await all(read.model.pushSubscriptions)).toEqual(pushSubscriptions);
    return all(read.repairs);
  };
  expect(await said({ pushSubscriptions })).toEqual([]);
  const again = await said({ pushSubscriptions, pushKeys: [] });
  expect(again.map(({ kind, id, say }) => [kind, id, say.key])).toEqual(["pb1", "pb2"].map((id) => ["pushSubscriptions", id, "archive.repair.notifications"]));
  // Whose browser it is and where it is reached are secrets still.
  expect(JSON.stringify(again)).not.toMatch(/push\.example\.com|Chrome|Firefox/);
});

/** For each kind: a record, a place whose id then names nothing, and a value over a limit. */
const HOSTILE: Record<InstallKind, { id: string; named?: [at: string, id: string]; over?: [at: string, value: unknown, max: number] }> = {
  accounts: { id: "ac2", named: ["personId", "p9"], over: ["scope", "x".repeat(4001), 4000] },
  organizations: { id: "or1", over: ["contentRetentionDays", 3651, 3650] },
  enrollments: { id: "en1", named: ["runnerId", "rn9"], over: ["limits.windows", Array(11).fill({}), 10] },
  personalGrants: { id: "ps1", named: ["enrollmentId", "en9"] },
  planCaps: { id: "pc1", named: ["personId", "p9"], over: ["caps.0.percent", 100, 99] },
  clients: { id: "cl1", named: ["personId", "p9"], over: ["identifier", `https://a.example.com/${"x".repeat(500)}`, 512] },
  resources: { id: "rs1", over: ["name", "x".repeat(6145), 6144] },
  clientResources: { id: "cr1", named: ["resourceId", "rs9"] },
  connections: { id: "cg1", named: ["clientId", "cl9"], over: ["label", "x".repeat(4001), 4000] },
  refreshTokens: { id: "rt1", named: ["connectionId", "cg9"], over: ["scopes", Array(100_001).fill("x"), 100_000] },
  accessTokens: { id: "at1", named: ["refreshTokenId", "rt9"], over: ["code", "x".repeat(4001), 4000] },
  consents: { id: "cn1", named: ["clientId", "cl9"], over: ["scopes", ["x".repeat(6145)], 6144] },
  assertions: { id: "as1", over: ["digest", "x".repeat(201), 200] },
  pushKeys: { id: "pk1" },
  pushSubscriptions: { id: "pb1", named: ["personId", "p9"], over: ["endpoint", `https://a.example.com/${"x".repeat(2048)}`, 2048] },
  pushDeliveries: { id: "pd1", named: ["aboutId", "qu99"] },
  notificationSettings: { id: "ns1", named: ["personId", "p9"] },
  summaries: { id: "ms1", named: ["personId", "p9"] },
  emailSends: { id: "es1", named: ["personId", "p9"] },
  emailDeliveries: { id: "ed2", named: ["aboutId", "j99"] },
};

test("in each kind, an id that names nothing, a value over its limit and a key the format doesn't have are each their own problem", async () => {
  for (const kind of INSTALL_KINDS) {
    const { id, named, over } = HOSTILE[kind];
    if (named)
      expect(await forged(kind, id, (r) => put(r, ...named)), kind).toEqual([{ key: "archive.noRecord", values: { record: id, at: named[0], id: named[1] } }]);
    if (over) {
      const at = Array.isArray(over[1]) && over[1].length === 1 ? `${over[0]}.0` : over[0];
      expect(await forged(kind, id, (r) => put(r, over[0], over[1])), kind).toEqual([{ key: "archive.limit", values: { record: id, at, max: over[2] } }]);
    }
    expect(await forged(kind, id, (r) => (r.somethingElse = 1)), kind).toEqual([{ key: "archive.unknownKey", values: { record: id, key: "somethingElse" } }]);
  }
});

test("what no install stores is refused: a token that isn't a hash, a key that isn't the pair's, a connection half ended, a push to an address in clear", async () => {
  const at = (record: string, path: string) => [{ key: "archive.record", values: { record, at: path } }];
  for (const [kind, id, path, value] of [
    ["refreshTokens", "rt1", "hash", "dcr_in-clear"],
    ["accessTokens", "at1", "hash", "dc_in-clear"],
    ["pushKeys", "pk1", "privateKey", `${"A".repeat(42)}I`],
    ["pushKeys", "pk1", "privateKey", "A".repeat(43)],
    ["pushKeys", "pk1", "publicKey", "B".repeat(87)],
    ["connections", "cg1", "endReason", "person"],
    ["pushSubscriptions", "pb1", "endpoint", "http://push.example.com/x"],
    ["clients", "cl1", "identifier", "javascript:alert(1)"],
    ["clients", "cl1", "metadata", "{"],
    ["enrollments", "en1", "identity", "ada@example.com"],
    ["organizations", "or1", "personRetentionDays", 0],
    ["summaries", "ms1", "on", "2026-02-30"],
    ["notificationSettings", "ns1", "summaryTimeZone", null],
    ["planCaps", "pc1", "caps", Array(2).fill({ window: "300", percent: 50 })],
  ] as const) {
    const found = await forged(kind, id, (r) => put(r, path, value));
    expect(found, `${kind} ${path}`).toEqual(at(id, kind === "pushKeys" ? "privateKey" : path));
  }
  expect(await forged("secrets", "s14", (r) => (r.value = "a token"))).toEqual(at("s14", "value"));
  expect(await forged("secrets", "s14", (r) => (r.runnerId = "rn9"))).toEqual([
    { key: "archive.noRecord", values: { record: "s14", at: "runnerId", id: "rn9" } },
  ]);
});

test("what the database has one of is refused twice, a token's hash and an install's key among them", async () => {
  const held = history();
  const cases: [InstallKind, { id: string }, string][] = [
    ["enrollments", { ...held.enrollments[0]!, id: "en9", enrolledAs: "enr_9" } as { id: string }, "harness"],
    ["planCaps", { ...held.planCaps[0]!, id: "pc9" }, "harness"],
    ["clients", { ...held.clients[0]!, id: "cl9" }, "identifier"],
    ["resources", { ...held.resources[0]!, id: "rs9" }, "identifier"],
    ["refreshTokens", { ...held.refreshTokens[0]!, id: "rt9" }, "hash"],
    ["accessTokens", { ...held.accessTokens[0]!, id: "at9" }, "hash"],
    ["assertions", { ...held.assertions[0]!, id: "as9" }, "digest"],
    ["pushSubscriptions", { ...held.pushSubscriptions[0]!, id: "pb9" }, "endpoint"],
    ["pushDeliveries", { ...held.pushDeliveries[0]!, id: "pd9" }, "aboutId"],
    ["notificationSettings", { ...held.notificationSettings[0]!, id: "ns9" }, "personId"],
    ["summaries", { ...held.summaries[0]!, id: "ms9" }, "personId"],
    ["emailSends", { ...held.emailSends[0]!, id: "es9" }, "personId"],
    ["emailDeliveries", { ...held.emailDeliveries[0]!, id: "ed9" }, "aboutId"],
  ];
  const again = async (kind: InstallKind, record: { id: string }) => {
    const archive = await withHistory();
    forge(archive, recordsEntry(kind), (text) => `${text}${JSON.stringify(record)}\n`);
    const found = await problems(archive);
    expect([await refusal({ [kind]: [...held[kind], record] }, true)], kind).toEqual(found);
    return found;
  };
  for (const [kind, record, at] of cases) expect(await again(kind, record), kind).toEqual([{ key: "archive.oneOnly", values: { record: record.id, at } }]);
  for (const kind of ["organizations", "pushKeys"] as const)
    expect(await again(kind, { ...held[kind][0]!, id: held[kind][0]!.id.replace("1", "9") })).toEqual([
      { key: "archive.tooManyRecords", values: { max: 1, entry: recordsEntry(kind) } },
    ]);
  // Two machines answering to one token.
  const secrets = [...setup().secrets, { id: "s99", runnerId: "rn2", field: "runnerTokenHash" as const, value: HASH }];
  const runners = [...setup().runners, { ...setup().runners[0]!, id: "rn2" }];
  expect(await refusal({ runners, secrets })).toEqual({ key: "archive.oneOnly", values: { record: "s99", at: "runnerTokenHash" } });
  // Two subscriptions a runner keeps under one id.
  const enrollments = [...held.enrollments, { ...held.enrollments[0]!, id: "en9", runnerId: "rn2" }];
  expect(await refusal({ runners, enrollments }, true)).toEqual({ key: "archive.oneOnly", values: { record: "en9", at: "enrolledAs" } });
});

/** Every text of a value, by its path. */
const texts = (value: unknown, path: string[] = []): string[][] =>
  typeof value === "string"
    ? [path]
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, item]) => texts(item, [...path, key]))
      : [];

test("no problem, repair or word the writer throws holds a value of a kind of secrets, and none is outside their folder", async () => {
  const held = history();
  const kinds = INSTALL_KINDS.filter(holdsSecrets);
  expect(kinds.map(recordsEntry).every((name) => name.startsWith("secrets/"))).toBe(true);
  const values = [MARK, hashOf("a"), hashOf("b"), hashOf("c"), held.pushKeys[0]!.privateKey];
  const archive = await withHistory();
  for (const [name, bytes] of archive.bytes)
    if (!name.startsWith("secrets/")) for (const value of values) expect(decode(bytes).includes(value), name).toBe(false);

  const breaks = [(v: string) => `${v}${MARK}`.repeat(400), (v: string) => [v, MARK], (v: string) => ({ [v]: MARK }), (v: string) => `${v}\u0000${MARK}`];
  let refused = 0;
  for (const kind of kinds)
    for (const record of held[kind] as { id: string }[])
      for (const path of texts(record).filter(([key]) => key !== "id"))
        for (const make of breaks) {
          const was = path.reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], record) as string;
          const edit = (r: Forged) => put(r, path.join("."), make(was));
          // A copy to change.
          const forgedOne = memoryArchive();
          for (const [name, bytes] of archive.bytes) forgedOne.bytes.set(name, bytes);
          forgeRecord(forgedOne, kind, record.id, edit);
          const found = await problems(forgedOne).catch(() => []);
          if (found.length > 0) refused++;
          const said = JSON.stringify(found);
          for (const value of values) expect(said.includes(value), `${record.id} ${path.join(".")}`).toBe(false);
        }
  expect(refused).toBeGreaterThan(100);
  // Whatever repairs one, later: what is there now isn't said.
  for (const kind of KINDS.filter(holdsSecrets)) {
    const [repair] = repairsOf(kind, { id: "x", hash: "before" }, { id: "x", hash: MARK } as { id: string });
    expect(JSON.stringify(repair), kind).not.toContain(MARK);
  }
});

test("a text that looks like the archive's mark is left as it is, as none of these names a thing by one", async () => {
  const clients = history().clients.map((c) => ({ ...c, name: "{{dispand:t9}}" }));
  expect((await readHistory(await withHistory({ clients }))).clients).toEqual(clients);
});

test("a person's picture and what an app says of itself travel whole, however long", async () => {
  const image = `data:image/png;base64,${"A".repeat(1_500_000)}`;
  const people = setup().people.with(0, { ...setup().people[0]!, image });
  const archive = await withHistory({ people });
  const named = (await readBack(archive)).people[0]!.image as { textId: string };
  expect(decode(archive.bytes.get(`texts/${named.textId}`)) === image).toBe(true);
});

test("no access, refresh or ID token a provider gave a sign-in is in the archive: the next sign-in there gets new ones", async () => {
  const [password, provider] = history().accounts;
  const tokens = { accessToken: `${MARK}-access`, refreshToken: `${MARK}-refresh`, idToken: `${MARK}-id` };
  const accounts = [password!, { ...provider!, ...tokens, accessTokenExpiresAt: T(4), refreshTokenExpiresAt: T(9) }];
  const archive = await withHistory({ accounts });
  const everything = [...archive.bytes.values()].map((bytes) => decode(bytes)).join("\n");
  for (const token of Object.values(tokens)) expect(everything).not.toContain(token);
  expect((await readHistory(archive)).accounts).toEqual([password, provider]);
});

test("each of these takes an id of what the reader holds, and as many again as there is one of while it is checked", () => {
  expect(heldBytes({ pushDeliveries: 1_000 }, 0)).toBe(1_000 * (8 + 15));
  expect(heldBytes({ consents: 1_000 }, 0)).toBe(1_000 * 8);
});
