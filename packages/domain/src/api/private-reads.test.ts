import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { memoryRateLimits } from "../connector/limits.ts";
import { router } from "../rpc/router.ts";
import type { TokenGroup } from "../tokens/model.ts";
import { privateMail, type PrivateMail } from "../triggers/test-support-private.ts";
import { receiveDelivery } from "../triggers/webhooks.ts";
import { handleApi } from "./http.ts";

// An access token reads no more than its person may: what is private to someone else isn't there, a manager's token included.

const NOT_FOUND = { status: 404, body: { error: "not_found" } };

/** What a GET of the read API answers `by`'s own token, given every group their role may have. */
async function reads(s: PrivateMail) {
  const app = { db: s.db, rateLimits: memoryRateLimits() };
  const tokenOf = async (context: PrivateMail["pat"], groups: TokenGroup[]) =>
    (await call(router.accessTokens.create, { name: "Export", days: 30, groups }, { context, path: ["accessTokens", "create"] })).token;
  const tokens = {
    pat: await tokenOf(s.pat, ["jobs", "rows"]),
    sam: await tokenOf(s.sam, ["jobs", "rows"]),
    mia: await tokenOf(s.mia, ["jobs", "rows", "audit", "usage"]),
    owner: await tokenOf(s.owner, ["jobs", "rows", "audit", "usage"]),
  };
  return async (by: keyof typeof tokens, path: string) => {
    const headers = { authorization: `Bearer ${tokens[by]}` };
    const response = await handleApi(new Request(`https://dispand.example.com/api/v1${path}`, { headers }), app);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
}

/** A delivery to `by`'s webhook trigger, sent with `key`, and the Job it starts. */
async function delivered(s: PrivateMail, by: PrivateMail["pat"], id: string, key: string) {
  const { path } = await call(router.triggers.replaceUrl, { id }, { context: by });
  const body = { body: "{}", raw: Buffer.from("{}"), signatures: {} as never, bytes: 2, contentType: "application/json", key };
  await receiveDelivery(s.db, s.owner.secrets, { secret: path.replace("/hooks/", ""), ...body }, s.time.now());
  s.time.add(60_000);
  await s.scheduler.tick();
  return (await s.jobsOf(id)).at(-1)!.id;
}
const pathOf = (triggerId: string, key: string) => `/triggers/${triggerId}/deliveries/${key}`;

/** The pages of the Audit `by`'s token reads, as one text. */
const auditOf = async (get: Awaited<ReturnType<typeof reads>>, by: "mia" | "owner") => {
  let text = "";
  for (let cursor: string | null = ""; cursor !== null;) {
    const { status, body } = await get(by, `/audit${cursor && `?cursor=${encodeURIComponent(cursor)}`}`);
    expect(status).toBe(200);
    text += JSON.stringify(body.rows);
    cursor = body.next as string | null;
  }
  return text;
};

test("a token reads no private trigger's Job, by its id or its delivery, nor any Audit row of the trigger, a manager's included", async () => {
  const s = await privateMail();
  const get = await reads(s);
  const hook = await s.make(s.pat, s.CONFIGS.webhook);
  expect(hook.access).toBe("private");
  const jobId = await delivered(s, s.pat, hook.id, "order-1");
  for (const by of ["pat", "sam", "mia", "owner"] as const)
    for (const path of [`/jobs/${jobId}`, pathOf(hook.id, "order-1")]) expect(await get(by, path), `${by} ${path}`).toEqual(NOT_FOUND);
  const open = await s.make(s.mia, s.CONFIGS.button, { access: "workspace" });
  for (const by of ["mia", "owner"] as const) {
    const told = await auditOf(get, by);
    expect(told).toContain(open.id);
    expect(told).not.toContain(hook.id);
  }
});

test("a delivery to a trigger made private since is found by its owner's token alone", async () => {
  const s = await privateMail(["shared"]);
  const get = await reads(s);
  const hook = await s.make(s.pat, s.CONFIGS.webhook, { access: "workspace" });
  const id = await delivered(s, s.pat, hook.id, "order-1");
  for (const by of ["pat", "sam", "mia"] as const) expect(await get(by, pathOf(hook.id, "order-1")), by).toMatchObject({ status: 200, body: { id } });
  await s.update(s.pat, hook.id, { access: "private" });
  for (const by of ["sam", "mia", "owner"] as const) expect(await get(by, pathOf(hook.id, "order-1")), by).toEqual(NOT_FOUND);
  expect(await get("pat", pathOf(hook.id, "order-1"))).toMatchObject({ status: 200, body: { id } });
});
