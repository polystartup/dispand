// The made-up business `npx dispand try` opens on, set up through the app's own API as its owner,
// and the scripts its model and runner play. Whatever the scripts don't cover gets SCRIPTED_ONLY,
// never a pretended result.
import type { ChatMessage, Turn } from "@dispand/fakes/model";
import { FakeRunner, type Message } from "@dispand/fakes/runner";

export const SELF_HOST = "https://github.com/polystartup/dispand/blob/main/docs/user/self-hosting/install.md";

/** The honest answer to anything the demo has no script for. */
export const SCRIPTED_ONLY =
  "This is a scripted demo, so I can't really answer that: every reply here is written in advance, and nothing you type reaches a model. " +
  `To work with real agents on Claude Code, Codex or a model API, self-host Dispand: ${SELF_HOST}`;

/** The app, called as its owner once `seed` signed them in: their cookies on every call. */
export class Api {
  cookies = "";
  /** The Set-Cookie headers of the owner's sign-in, for the browser's one-time sign-in link. */
  setCookies: string[] = [];
  constructor(readonly origin: string) {}

  async post(path: string, body: unknown, headers: Record<string, string> = {}) {
    // the demo's own app on 127.0.0.1 (a Semgrep SSRF false positive)
    // nosemgrep
    const res = await fetch(new URL(path, this.origin), {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.origin, ...(this.cookies && { cookie: this.cookies }), ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (): Promise<unknown> => res.json(), res };
  }

  async rpc<T>(path: string, input?: unknown): Promise<T> {
    const { status, res } = await this.post(`/api/rpc/${path}`, input === undefined ? {} : { json: input }, { "x-csrf-token": "orpc" });
    if (status !== 200) throw new Error(`${path}: HTTP ${status} ${(await res.text()).slice(0, 300)}`);
    return ((await res.json()) as { json: T }).json;
  }
}

const OWNER = { name: "Sam Rivera", email: "sam@example.com" };
const STATUS = ["New", "Confirmed", "Delivered", "Invoiced"] as const;
const ORDERS: [order: string, cafe: string, bags: number, status: (typeof STATUS)[number]][] = [
  ["#1038", "Lantern Diner", 8, "Invoiced"],
  ["#1040", "Juniper Bakery", 6, "New"],
  ["#1041", "Corner Books Café", 4, "New"],
  ["#1042", "Harbor Café", 12, "Delivered"],
];
const INVOICE = { cafe: "Harbor Café", order: "#1042", amount: "$412.80" };
const ROASTS: [coffee: string, kilos: number, day: string][] = [
  ["Ethiopia Guji", 24, "Tuesday"],
  ["Colombia Huila", 18, "Wednesday"],
];

/** What each scripted Job is told, which is also how its script recognizes it. */
const TASK = {
  confirm: "Confirm the wholesale orders marked New.",
  invoice: "Send the invoices of the delivered orders.",
  roast: "Plan this week's roasts from the open orders.",
};

export type Demo = { runner: FakeRunner; orders: Map<string, string>; triggers: string[] };

type Table = { id: string; fields: { id: string; name: string }[] };

async function table(api: Api, name: string, extra: { name: string; type: string; choices?: { id: string; label: string }[] }[]) {
  const made = await api.rpc<{ id: string }>("tables/create", { name });
  for (const field of extra) await api.rpc("fields/create", { tableId: made.id, ...field });
  const { fields } = await api.rpc<Table>("tables/get", { id: made.id });
  // Rows are written by field id: `values` turns names into ids.
  const byName = new Map(fields.map((f) => [f.name, f.id]));
  return {
    id: made.id,
    values: (named: Record<string, unknown>) => Object.fromEntries(Object.entries(named).map(([name, v]) => [byName.get(name) ?? name, v])),
  };
}

/**
 * The owner (first-run setup, as the setup page does it), signed in; then the business: two
 * tables, a runner and a scripted model, two agents, Stem, three buttons and a weekly workflow.
 * Returns what `playRunner` plays.
 */
export async function seed(api: Api, setupCode: string, modelUrl: string): Promise<Demo> {
  const password = crypto.randomUUID();
  await api.rpc("auth/setup", { ...OWNER, organizationName: "Ember & Oak Coffee Roasters", workspaceName: "Wholesale", setupCode, password });
  const { status, res } = await api.post("/api/auth/sign-in/email", { email: OWNER.email, password });
  if (status !== 200) throw new Error(`sign-in: HTTP ${status}`);
  api.setCookies = res.headers.getSetCookie();
  api.cookies = api.setCookies.map((c) => c.split(";")[0]).join("; ");

  const orders = await table(api, "Wholesale orders", [
    { name: "Café", type: "text" },
    { name: "Bags", type: "number" },
    { name: "Status", type: "single-select", choices: STATUS.map((label) => ({ id: label.toLowerCase(), label })) },
  ]);
  const ids = new Map<string, string>();
  for (const [order, cafe, bags, status] of ORDERS) {
    const row = await api.rpc<{ id: string }>("rows/create", {
      tableId: orders.id,
      values: orders.values({ Name: order, Café: cafe, Bags: bags, Status: status.toLowerCase() }),
    });
    ids.set(order, row.id);
  }
  const roasts = await table(api, "Roast plan", [
    { name: "Kilos", type: "number" },
    { name: "Day", type: "text" },
  ]);

  const model = await api.rpc<{ id: string }>("harnesses/create", {
    type: "cloud",
    name: "Scripted model",
    kind: "openai-compatible",
    baseUrl: modelUrl,
    model: "scripted-model",
    systemPrompt: "",
  });
  // Free: the scripted model costs nothing, so no budget pauses the demo.
  await api.rpc("spending/setPrice", { harnessId: model.id, model: "scripted-model", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  await api.rpc("agents/ensureAssistant", { harnessId: model.id });

  const runner = await FakeRunner.pair(api, "Demo laptop", undefined, ["billing"]);
  const billing = api.rpc<{ id: string }>("tools/create", { kind: "runner", name: "Billing", runnerId: runner.runnerId, runnerTool: "billing" });
  const discover = await runner.waitFor("tool.discover");
  runner.reply({
    type: "tool.discovered",
    requestId: discover.requestId,
    actions: [{ name: "send_invoice", description: "Email an invoice to a café", inputSchema: { type: "object" } }],
  });
  const tool = await billing;
  const claude = await api.rpc<{ id: string }>("harnesses/create", {
    name: "Claude Code on Demo laptop",
    runnerId: runner.runnerId,
    kind: "claude-code",
    permissionMode: "default",
  });

  const desk = await api.rpc<{ id: string }>("agents/create", {
    name: "Order desk",
    harnessId: claude.id,
    systemPrompt: "You run Ember & Oak's wholesale orders: confirm new ones, and invoice the delivered ones.",
    toolIds: [tool.id],
    bundles: ["data"],
    dataTables: [orders.id],
  });
  const planner = await api.rpc<{ id: string }>("agents/create", {
    name: "Roast planner",
    harnessId: model.id,
    systemPrompt: "You plan the roastery's week from the open wholesale orders.",
    bundles: ["data"],
    dataTables: [orders.id, roasts.id],
  });
  const button = (agentId: string, name: string, instructions: string) =>
    api.rpc<{ id: string }>("triggers/create", { agentId, name, instructions, config: { kind: "manual", placement: "button" } });
  const triggers = [
    await button(desk.id, "Confirm new orders", TASK.confirm),
    await button(desk.id, "Invoice delivered orders", TASK.invoice),
    await button(planner.id, "Plan the week's roasts", TASK.roast),
  ];
  const workflow = await api.rpc<{ id: string }>("workflows/create", { name: "Monday roast plan" });
  await api.rpc("workflows/update", {
    id: workflow.id,
    name: "Monday roast plan",
    def: {
      trigger: {
        type: "schedule",
        field: {
          id: "n_monday",
          key: "monday",
          type: "schedule",
          label: "Mondays at 7:00",
          cron: "0 7 * * 1",
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      },
      steps: [{ id: "n_plan", key: "plan", type: "agent", name: "Plan the roasts", agentId: planner.id, prompt: TASK.roast }],
      edges: [{ from: "n_monday", to: "n_plan" }],
    },
  });
  roastTable = { id: roasts.id };
  return { runner, orders: ids, triggers: triggers.map((t) => t.id) };
}

let roastTable: { id: string } | undefined;

/** The scripted model: the Roast planner's Job writes its plan; anything else gets SCRIPTED_ONLY. */
export function replyAs(messages: ChatMessage[]): Turn {
  const asked = messages.some((m) => m.role === "user" && m.content?.includes(TASK.roast));
  const calls = messages.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
  if (!asked || !roastTable) return { text: SCRIPTED_ONLY };
  if (calls === 0)
    return { text: "Two cafés ordered beans this week, so I'm planning two roasts.", call: { name: "rows_list", args: { tableId: roastTable.id } } };
  const roast = ROASTS[calls - 1];
  if (roast) return { call: { name: "rows_create", args: { tableId: roastTable.id, values: { Name: roast[0], Kilos: roast[1], Day: roast[2] } } } };
  return { text: `Planned ${ROASTS.length} roasts in Roast plan: ${ROASTS.map(([coffee, kilos, day]) => `${coffee}, ${kilos} kg on ${day}`).join("; ")}.` };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls one of Dispand's own tools as the Job's CLI session would, with the Job's token. */
/** Calls one of the Job's Dispand tools; whether it did what was asked (a refusal comes back as a result with `isError`). */
async function jobTool(api: Api, token: string, name: string, args: unknown): Promise<boolean> {
  const res = await api.post(
    "/mcp/job",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", cookie: "" },
  );
  if (res.status !== 200) return false;
  // The reply is JSON, or one server-sent event (`data: {…}`) holding it.
  const text = await res.res.text();
  const { result } = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result?: { isError?: boolean } };
  return !!result && !result.isError;
}

/** Starts the three buttons' Jobs, then plays every session the runner gets, until the process ends. */
export async function playRunner(api: Api, demo: Demo) {
  const { runner } = demo;
  const waiting = new Map<string, (answer: Extract<Message, { type: "session.answer" }>) => void>();
  const play = async (start: Extract<Message, { type: "session.start" }>["start"]) => {
    const id = start.sessionId;
    const say = (delta: string) => runner.emit(id, { type: "text", delta });
    const end = (text: string) => {
      // The transcript shows text events; the result alone only ends the Job.
      runner.emit(id, { type: "text", delta: text, newMessage: true });
      runner.emit(id, { type: "result", text });
      runner.emit(id, { type: "session-ended" });
    };
    if (start.prompt.includes(TASK.confirm) && start.jobToken) {
      say("Checking the orders marked New. ");
      await pause(1500);
      for (const order of ["#1040", "#1041"]) {
        runner.emit(id, { type: "tool", name: "mcp__job__rows_update", status: "started" });
        const done = await jobTool(api, start.jobToken, "rows_update", { id: demo.orders.get(order), values: { Status: "confirmed" } });
        runner.emit(id, { type: "tool", name: "mcp__job__rows_update", status: "done" });
        if (!done)
          return end(`I couldn't confirm ${order}: Dispand refused the update (was its row changed or deleted?). (A scripted demo: it doesn't try again.)`);
        await pause(800);
      }
      return end("Confirmed #1040 (Juniper Bakery, 6 bags) and #1041 (Corner Books Café, 4 bags).");
    }
    if (start.prompt.includes(TASK.invoice) && start.jobToken) {
      const server = start.mcpServers.find((s) => s.type === "runner")?.name ?? "billing";
      say(`${INVOICE.order} for ${INVOICE.cafe} was delivered. Its invoice is ${INVOICE.amount}; sending it needs your approval.`);
      await pause(1000);
      const answered = new Promise<Extract<Message, { type: "session.answer" }>>((resolve) => waiting.set(id, resolve));
      runner.emit(id, {
        type: "question",
        questionId: "invoice",
        payload: { kind: "permission", toolName: `mcp__${server}__send_invoice`, input: INVOICE, canAlwaysAllow: false },
      });
      const { answer } = await answered;
      if (answer.kind !== "permission" || answer.decision === "deny") return end(`Understood: I didn't send the invoice for ${INVOICE.order}.`);
      runner.emit(id, { type: "tool", name: `mcp__${server}__send_invoice`, status: "started" });
      await pause(1000);
      runner.emit(id, { type: "tool", name: `mcp__${server}__send_invoice`, status: "done" });
      if (!(await jobTool(api, start.jobToken, "rows_update", { id: demo.orders.get(INVOICE.order), values: { Status: "invoiced" } })))
        return end(
          `I couldn't mark ${INVOICE.order} Invoiced: Dispand refused the update (was its row changed or deleted?). (A scripted demo: no e-mail left this computer.)`,
        );
      return end(`Invoice for ${INVOICE.order} sent, and the order is marked Invoiced. (A scripted demo: no e-mail left this computer.)`);
    }
    // Anything else: the honest answer. A Job (not a chat) ends with it, or it would stay open.
    if (!start.interactive) return end(SCRIPTED_ONLY);
    runner.emit(id, { type: "turn-start", turnId: `t_${id}`, interruptible: false });
    say(SCRIPTED_ONLY);
    runner.emit(id, { type: "turn-end", turnId: `t_${id}` });
  };
  for (const triggerId of demo.triggers) await api.rpc("jobs/start", { triggerId });
  for (;;) {
    const msg = await runner.next(24 * 60 * 60 * 1000).catch(() => undefined);
    if (!msg) continue;
    if (msg.type === "session.start") void play(msg.start).catch(() => {});
    else if (msg.type === "session.answer") waiting.get(msg.sessionId)?.(msg);
    else if (msg.type === "session.send") {
      runner.emit(msg.sessionId, { type: "turn-start", turnId: `t_${msg.n}`, interruptible: false });
      runner.emit(msg.sessionId, { type: "text", delta: SCRIPTED_ONLY, newMessage: true });
      runner.emit(msg.sessionId, { type: "turn-end", turnId: `t_${msg.n}` });
    }
  }
}
