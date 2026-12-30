import { ORPCError } from "@orpc/client";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { MutationObserver, QueryObserver } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import * as roleChange from "./role-change.ts";
import { createQueryClient, forgetRun, PLUGIN_WORK, staleQueries } from "./query-client.ts";

vi.mock("./role-change.ts", async (original: () => Promise<object>) => ({ ...(await original()), noteChangeRefused: vi.fn() }));

const fake = {
  skills: { list: vi.fn(async () => []), get: vi.fn(async () => ({})), create: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) },
  tools: { list: vi.fn(async () => []), update: vi.fn(async () => ({})) },
  agents: { list: vi.fn(async () => []) },
  widgets: { saveLayout: vi.fn(async () => ({})) },
  pages: { list: vi.fn(async () => []) },
  plugins: { uninstall: vi.fn(async () => ({})) },
};
const orpc = createTanstackQueryUtils(fake as never) as never as Record<
  string,
  Record<string, { queryOptions: (o?: object) => never; mutationOptions: (o?: object) => never }>
>;

/** Every query read through `watch` stays mounted, as a screen's would. */
function setup() {
  const client = createQueryClient({ defaultOptions: { queries: { retry: false } } });
  const watch = (options: never) => {
    const observer = new QueryObserver(client, options);
    observer.subscribe(() => {});
  };
  const run = (procedure: { mutationOptions: (o?: object) => never }, options?: object, variables: unknown = {}) =>
    new MutationObserver(client, procedure.mutationOptions(options)).mutate(variables as never);
  return { client, watch, run };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a mutation reads again its own namespace and no other", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.skills!.list!.queryOptions());
  watch(orpc.skills!.get!.queryOptions({ input: { id: "a" } }));
  watch(orpc.pages!.list!.queryOptions());
  await settle();
  vi.clearAllMocks();
  await run(orpc.skills!.create!);
  await settle();
  expect(fake.skills.list).toHaveBeenCalledTimes(1);
  expect(fake.skills.get).toHaveBeenCalledTimes(1);
  expect(fake.pages.list).not.toHaveBeenCalled();
});

test("a mutation that changes more than its namespace reads those again too", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.tools!.list!.queryOptions());
  watch(orpc.agents!.list!.queryOptions());
  await settle();
  vi.clearAllMocks();
  await run(orpc.tools!.update!);
  await settle();
  expect(fake.tools.list).toHaveBeenCalledTimes(1);
  expect(fake.agents.list).toHaveBeenCalledTimes(1);
});

test("the queries are read again before the mutation's own callback runs", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.skills!.list!.queryOptions());
  await settle();
  vi.clearAllMocks();
  const seen: number[] = [];
  await run(orpc.skills!.create!, { onSuccess: () => seen.push(fake.skills.list.mock.calls.length) });
  expect(seen).toEqual([1]);
});

test("a delete reads the lists again, not the deleted one's own details", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.skills!.list!.queryOptions());
  watch(orpc.skills!.get!.queryOptions({ input: { id: "a" } }));
  await settle();
  vi.clearAllMocks();
  await run(orpc.skills!.delete!);
  await settle();
  expect(fake.skills.list).toHaveBeenCalledTimes(1);
  expect(fake.skills.get).not.toHaveBeenCalled();
});

test("a mutation that fails, or one that reads again by itself, reads nothing", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.skills!.list!.queryOptions());
  watch(orpc.pages!.list!.queryOptions());
  await settle();
  vi.clearAllMocks();
  fake.skills.create.mockRejectedValueOnce(new Error("no"));
  await run(orpc.skills!.create!).catch(() => {});
  await run(orpc.widgets!.saveLayout!);
  await settle();
  expect(fake.skills.list).not.toHaveBeenCalled();
  expect(fake.pages.list).not.toHaveBeenCalled();
});

test.each<[string, string, string]>([
  ["runs", "stop", "list closed"],
  ["workspace", "revokeInvitation", "invitations"],
])("a failed %s.%s reads %s again, and nothing else, without waiting for it", async (namespace, procedure, list) => {
  const { client } = setup();
  const invalidate = vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}));
  const mutation = new MutationObserver(client, {
    mutationKey: [[namespace, procedure], { type: "mutation" }],
    mutationFn: () => Promise.reject(new Error("no")),
  });
  await expect(mutation.mutate()).rejects.toThrow("no");
  expect(invalidate.mock.calls).toEqual(list.split(" ").map((l) => [{ queryKey: [[namespace, l]] }]));
});

test("a dry run reads nothing again", async () => {
  vi.clearAllMocks();
  const { watch, run } = setup();
  watch(orpc.skills!.list!.queryOptions());
  await settle();
  vi.clearAllMocks();
  await run(orpc.skills!.create!, undefined, { dryRun: true });
  await settle();
  expect(fake.skills.list).not.toHaveBeenCalled();
});

test("only a mutation made by oRPC has a key to read from", () => {
  expect(staleQueries(undefined)).toEqual([]);
  expect(staleQueries(["turn", "run_1", "stop"])).toEqual([]);
  expect(staleQueries([["tables", "rename"], { type: "mutation" }])).toEqual(["tables"]);
  // The page shows the accounts on the tools the trigger's agent has: a later one, as the trigger is allowed, is shown too.
  expect(staleQueries([["triggers", "allowAccount"], { type: "mutation" }])).toEqual(["triggers", "agents.get", "tools.list"]);
  // The approval page waits on this read alone to say the runner is paired.
  expect(staleQueries([["runners", "approvePairing"], { type: "mutation" }])).toEqual(["runners.list"]);
  expect(staleQueries([["plugins", "install"], { type: "mutation" }])).toEqual(
    expect.arrayContaining(["plugins", "tables", "triggers", "tools", "skills", "agents"]),
  );
});

/** What each procedure that changes more than its own namespace reads again, as the screens that once did it by hand did. */
test.each([
  [
    ["runs", "acknowledge"],
    ["runs.access", "runs.failures", "questions.count", "audit.list"],
  ],
  [
    ["jobs", "start"],
    ["jobs", "triggers", "runs.list", "runs.conversations"],
  ],
  [
    ["spending", "setBudget"],
    ["spending", "triggers"],
  ],
  [
    ["spending", "setJobLimit"],
    ["spending", "triggers"],
  ],
  [
    ["spending", "topUp"],
    ["spending", "questions"],
  ],
  [
    ["workspace", "setCheckpoint"],
    ["workspace.checkpoint", "spending"],
  ],
  [
    ["questions", "answer"],
    ["questions", "runs.conversations", "tools.setupReadiness", "rows"],
  ],
  [
    ["questions", "answerTogether"],
    ["questions", "runs.conversations", "tools.setupReadiness"],
  ],
  [
    ["tools", "tickSetupStep"],
    ["tools.setupReadiness", "questions.setups", "questions.count"],
  ],
  [
    ["tools", "sendSetupStep"],
    ["tools.setupReadiness", "questions.setups", "questions.count"],
  ],
  [
    ["tools", "postponeSetup"],
    ["questions.setups", "questions.count"],
  ],
  [
    ["questions", "consent"],
    ["questions", "runs.conversations"],
  ],
  [
    ["questions", "letGoOn"],
    ["questions", "runs"],
  ],
  [
    ["questions", "stopJobLimit"],
    ["questions", "runs"],
  ],
  [
    ["agents", "update"],
    ["agents", "assistantCommands"],
  ],
  [
    ["agents", "ensureAssistant"],
    ["agents", "assistantCommands", "skills", "triggers"],
  ],
  [
    ["plugins", "uninstall"],
    [...PLUGIN_WORK, "jobs"],
  ],
])("a successful %j reads again %j", (path, expected) => {
  expect(staleQueries([path, { type: "mutation" }])).toEqual(expected);
});

test("a mutation of an oRPC namespace with no entry keeps reading its own", () => {
  // Listed ones above read more; these did their own namespace by hand and now need no entry.
  for (const path of [
    ["spending", "setPrice"],
    ["spending", "setTimeZone"],
    ["questions", "acknowledge"],
    ["questions", "mute"],
  ])
    expect(staleQueries([path, { type: "mutation" }])).toEqual([path[0]]);
});

test.each([
  ["spending", "setBudget", ["spending", "triggers"]],
  ["spending", "setJobLimit", ["spending", "triggers"]],
  ["spending", "setTimeZone", ["spending"]],
  ["workspace", "setCheckpoint", ["workspace.checkpoint", "spending"]],
  ["spending", "topUp", ["questions", "spending"]],
  ["questions", "acknowledge", ["questions"]],
  ["questions", "mute", ["questions"]],
  ["questions", "letGoOn", ["questions", "runs"]],
  ["tools", "update", ["tools.list"]],
  ["tools", "authorize", ["tools.list", "tools.get"]],
  ["tools", "fillSettings", ["tools.list", "tools.get"]],
  ["plugins", "resetOverride", ["tools.list", "triggers.list"]],
  ["questions", "stopJobLimit", ["questions", "runs"]],
  ["accessTokens", "revoke", ["accessTokens.list"]],
])("a failed %s.%s reads %j again", async (namespace, procedure, lists) => {
  const { client } = setup();
  const invalidate = vi.spyOn(client, "invalidateQueries").mockReturnValue(new Promise(() => {}));
  const mutation = new MutationObserver(client, {
    mutationKey: [[namespace, procedure], { type: "mutation" }],
    mutationFn: () => Promise.reject(new Error("no")),
  });
  await expect(mutation.mutate()).rejects.toThrow("no");
  expect(invalidate.mock.calls).toEqual(lists.map((list: string) => [{ queryKey: [list.split(".")] }]));
});

test("a query is asked again up to three times, but not after the server refused it", async () => {
  const client = createQueryClient();
  const retry = client.getDefaultOptions().queries!.retry as (failures: number, error: Error) => boolean;
  expect(retry(0, new Error("down"))).toBe(true);
  expect(retry(2, new Error("down"))).toBe(true);
  expect(retry(3, new Error("down"))).toBe(false);
  expect(retry(0, new ORPCError("NOT_FOUND", { status: 404 }))).toBe(false);
  expect(retry(0, new ORPCError("INTERNAL_SERVER_ERROR", { status: 500 }))).toBe(true);
});

test("a run refused leaves nothing in the page but its refusal, and the sidebar's list is read again", () => {
  const client = createQueryClient();
  const key = (path: string[], input: object) => [path, { input, type: "query" }];
  const [of, other, refusal, list] = [
    key(["runs", "get"], { runId: "run_1" }),
    key(["runs", "get"], { runId: "run_2" }),
    key(["runs", "access"], { runId: "run_1" }),
    key(["runs", "conversations"], {}),
  ];
  for (const each of [of, other, refusal]) client.setQueryData(each, "kept");
  client.setQueryData(list, [{ id: "run_1" }, { id: "run_2" }]);
  forgetRun(client, "run_1");
  expect(client.getQueryData(of)).toBeUndefined();
  expect(client.getQueryData(list)).toEqual([{ id: "run_2" }]);
  expect([other, refusal, list].map((each) => client.getQueryState(each)?.isInvalidated)).toEqual([false, false, true]);
  // A list that failed loses it too, and still says it failed.
  client
    .getQueryCache()
    .find({ queryKey: list })!
    .setState({ status: "error", error: new Error("down") });
  forgetRun(client, "run_2");
  expect(client.getQueryState(list)).toMatchObject({ status: "error", data: [] });
});

test("a run refused leaves an agent's lists in the sidebar, one page or several", () => {
  const client = createQueryClient();
  const page = [["runs", "list"], { input: { agentId: "a", underWay: true }, type: "query" }];
  const pages = [["runs", "list"], { input: { agentId: "a" }, type: "infinite" }];
  client.setQueryData(page, [{ id: "run_1" }, { id: "run_2" }]);
  client.setQueryData(pages, { pages: [[{ id: "run_1" }], [{ id: "run_3" }]], pageParams: [undefined, "next"] });
  forgetRun(client, "run_1");
  expect(client.getQueryData(page)).toEqual([{ id: "run_2" }]);
  expect(client.getQueryData(pages)).toEqual({ pages: [[], [{ id: "run_3" }]], pageParams: [undefined, "next"] });
  expect(client.getQueryState(page)?.isInvalidated).toBe(true);
});

test("a refused dry run isn't a lost change, a refused change is", async () => {
  const { client } = setup();
  const refuse = (variables: unknown) =>
    new MutationObserver(client, { mutationKey: [["skills", "create"], { type: "mutation" }], mutationFn: () => Promise.reject(new Error("no")) })
      .mutate(variables as never)
      .catch(() => {});
  const noted = vi.mocked(roleChange.noteChangeRefused);
  noted.mockClear();
  await refuse({ dryRun: true });
  expect(noted).not.toHaveBeenCalled();
  await refuse({});
  expect(noted).toHaveBeenCalledOnce();
});
