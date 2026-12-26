import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { InstalledTools } from "./executor.ts";
import { fillLastPoll, itemsOf, MAX_ITEM_BYTES, MAX_TOKEN, nextToken, pollCaller } from "./poll.ts";
import { startFakeMcp } from "./test-server.ts";
import { stored } from "../messages/index.ts";

test("a poll reads a result's JSON text when its structured content is null or a list", async () => {
  const content = [{ type: "text" as const, text: '{"items":[]}' }];
  const actions = [
    { name: "none", call: () => ({ content, structuredContent: null }) },
    { name: "list", call: () => ({ content, structuredContent: [1] }) },
  ];
  // Only 2026-07-28 lets the structured content be anything but an object.
  const server = await startFakeMcp(actions, "streamable-http", { serving: "modern" });
  onTestFinished(() => server.close());
  const context = await ownerContext();
  const { id } = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, id));
  const polls = pollCaller(new InstalledTools(context.db, context.secrets, context.tools), { call: () => Promise.reject(new Error("no runner")) });
  const data = { ok: true, data: { items: [] }, hasMore: false };
  expect(await polls.call(tool!, { triggerId: "trig_none" }, "none", {})).toEqual(data);
  expect(await polls.call(tool!, { triggerId: "trig_none" }, "list", {})).toEqual(data);
});

test("{{lastPoll}} is filled in every string, nested ones included, and keys are left as they are", () => {
  expect(fillLastPoll({ filter: "gt {{lastPoll}}", nested: [{ "{{lastPoll}}": "{{lastPoll}}" }], top: 10 }, "2026-11-12T09:00:00.000Z")).toEqual({
    filter: "gt 2026-11-12T09:00:00.000Z",
    nested: [{ "{{lastPoll}}": "2026-11-12T09:00:00.000Z" }],
    top: 10,
  });
});

test("{{lastPollEpoch}} is the same time in whole seconds, rounded down", () => {
  expect(fillLastPoll({ query: "in:inbox after:{{lastPollEpoch}}", since: "{{lastPoll}}" }, "2026-11-12T09:00:00.999Z")).toEqual({
    query: "in:inbox after:1794474000",
    since: "2026-11-12T09:00:00.999Z",
  });
});

test("{{lastPollDay}} is the day before, so a search index that lists an item late still finds it", () => {
  expect(fillLastPoll({ query: "created:>={{lastPollDay}}" }, "2026-11-12T00:30:00.000Z")).toEqual({ query: "created:>=2026-11-11" });
});

test("items are the list at the path, each with its id; without an id they are counted, twice kept once, too large kept without content", () => {
  const big = "x".repeat(MAX_ITEM_BYTES);
  const data = { page: { value: [{ id: "a" }, { meta: { id: 7 } }, { id: "a" }, { id: { x: 1 } }, { id: "b", body: big }] } };
  expect(itemsOf(data, "page.value", "id")).toEqual({
    items: [
      { id: "a", content: '{"id":"a"}', tooLarge: false },
      { id: "b", content: "", tooLarge: true },
    ],
    noId: 2,
  });
  expect(itemsOf(data, "page.value", "meta.id")).toMatchObject({ items: [{ id: "7" }], noId: 4 });
  expect(itemsOf([{ id: 1 }], "", "id")).toMatchObject({ items: [{ id: "1" }] });
  expect(itemsOf(data, "page", "id")).toEqual({ error: stored("tools.poll.noList", { path: "page" }) });
  expect(itemsOf({}, "", "id")).toEqual({ error: stored("tools.poll.notList") });
  // A result with nothing in it is no item, as Google's servers answer when nothing matches; one holding something else still fails.
  expect(itemsOf({}, "files", "id")).toEqual({ items: [], noId: 0 });
  expect(itemsOf({ items: [] }, "files", "id")).toEqual({ error: stored("tools.poll.noList", { path: "files" }) });
  // Nor a page holding only its next page's token, as Drive may return before the end of a large search: the walk follows it.
  const drive = { path: "nextPageToken", argument: "pageToken" };
  expect(itemsOf({ nextPageToken: "t" }, "files", "id", drive)).toEqual({ items: [], noId: 0 });
  expect(itemsOf({ nextPageToken: "t" }, "files", "id")).toEqual({ error: stored("tools.poll.noList", { path: "files" }) });
  expect(itemsOf({ nextPageToken: "t", items: [] }, "files", "id", drive)).toEqual({ error: stored("tools.poll.noList", { path: "files" }) });
  // All of them, however many: one left out could fall before the next `{{lastPoll}}`.
  expect(
    (
      itemsOf(
        Array.from({ length: 5000 }, (_, i) => ({ id: i })),
        "",
        "id",
      ) as { items: unknown[] }
    ).items,
  ).toHaveLength(5000);
});

test("the next page's token is the query parameter of a link, or the value itself; none ends the walk; one that can't be followed fails", () => {
  const graph = { path: "@odata.nextLink", query: "$skiptoken", argument: "skiptoken" };
  expect(nextToken({ value: [], "@odata.nextLink": "https://graph.example.com/v1.0/me/messages?$skiptoken=abc&$top=10" }, graph)).toEqual({ token: "abc" });
  expect(nextToken({ value: [] }, graph)).toEqual({ token: null });
  expect(nextToken({ "@odata.nextLink": null }, graph)).toEqual({ token: null });
  expect(nextToken({ "@odata.nextLink": "not a link" }, graph)).toEqual({ error: stored("tools.poll.nextNotLink", { path: "@odata.nextLink" }) });
  expect(nextToken({ "@odata.nextLink": "https://graph.example.com/v1.0/me/messages?$top=10" }, graph)).toEqual({
    error: stored("tools.poll.nextNoQuery", { query: "$skiptoken" }),
  });
  const plain = { path: "page.next", argument: "cursor" };
  expect(nextToken({ page: { next: "c2" } }, plain)).toEqual({ token: "c2" });
  expect(nextToken({ page: { next: 2 } }, plain)).toEqual({ error: stored("tools.poll.nextNotText", { path: "page.next" }) });
  expect(nextToken({ page: { next: "x".repeat(MAX_TOKEN + 1) } }, plain)).toEqual({ error: stored("tools.poll.nextTooLong") });
});
