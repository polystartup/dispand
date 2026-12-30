// @vitest-environment jsdom
import { stored } from "@dispand/domain/messages/index.ts";
import { addStep, defaultWorkflowDef, type WorkflowDef } from "@dispand/domain/workflows/model";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";
import { NO_WORK } from "../../test/fixtures.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RunSteps } = await import("./RunSteps.tsx");

afterEach(cleanup);

/** Chat "Brief" → For each (Summarize) → Wrap up. */
function workflow(): WorkflowDef {
  let def = defaultWorkflowDef("n_brief");
  def = { ...def, trigger: { type: "manual", field: { id: "n_brief", key: "brief", type: "chat", label: "Brief", agentId: "", prompt: "" } } };
  def = addStep(def, { after: "n_brief" }, "n_each", "loop");
  def = addStep(def, { loop: "n_each" }, "n_sum", "agent");
  def = addStep(def, { after: "n_each" }, "n_wrap", "agent");
  const names: Record<string, string> = { n_each: "Each", n_sum: "Summarize", n_wrap: "Wrap up" };
  def = { ...def, steps: def.steps.map((s) => ({ ...s, name: names[s.id] ?? s.name })) };
  return {
    ...def,
    steps: def.steps.map((s) => (s.id === "n_each" && s.type === "loop" ? { ...s, list: { type: "output", nodeId: "n_brief", name: "items" } } : s)),
  };
}

let seconds = 0;
type Step = RunSnapshot["steps"][number];
function row(id: string, nodeId: string, iteration: number, over: Partial<Step> = {}): Step {
  seconds += 1;
  return {
    id,
    runId: "run_1",
    nodeId,
    iteration,
    status: "succeeded",
    outputs: null,
    error: null,
    startedAt: new Date(2026, 10, 7, 9, 0, seconds),
    finishedAt: new Date(2026, 10, 7, 9, 0, seconds),
    queuedAt: null,
    interactive: false,
    turnStatus: "unknown",
    turnId: null,
    interruptible: false,
    prompt: null,
    ...over,
  };
}

function snapshot(steps: Step[]): RunSnapshot {
  return { run: {}, steps, messages: [], questions: [] } as unknown as RunSnapshot;
}

function show(steps: Step[]) {
  render(<RunSteps state={snapshot(steps)} def={workflow()} agentNames={new Map()} />);
}

test("RunSteps groups body steps by iteration", () => {
  seconds = 0;
  show([
    row("s0", "n_brief", 0, { outputs: { items: '["a","b","c"]' } }),
    row("s1", "n_each", 0, { status: "running" }),
    row("s2", "n_sum", 1, { outputs: { summary: "A" } }),
    row("s3", "n_sum", 2, { outputs: { summary: "B" } }),
    row("s4", "n_sum", 3, { status: "running", startedAt: new Date(2026, 10, 7, 9, 1, 0), finishedAt: null }),
  ]);
  const summaries = screen.getAllByText(/^Iteration \d/);
  expect(summaries.map((s) => s.textContent)).toEqual(["Iteration 1 of 3", "Iteration 2 of 3", "Iteration 3 of 3"]);
  // Only the latest is open; the body steps are inside their iteration, not in the top-level list.
  expect(summaries.map((s) => (s.closest("details") as HTMLDetailsElement).open)).toEqual([false, false, true]);
  const iteration = summaries[0]!.closest("details")!;
  expect(within(iteration).getByRole("region", { name: "Summarize" })).toBeTruthy();
  expect(screen.getAllByRole("region", { name: "Summarize" })).toHaveLength(3);
  expect(screen.getAllByRole("region", { name: "Each" })).toHaveLength(1);
});

test("a step waiting for a slot of its harness shows as queued", () => {
  seconds = 0;
  show([row("s0", "n_brief", 0, { status: "pending", startedAt: null, finishedAt: null, queuedAt: new Date(2026, 10, 7, 9, 0, 0) })]);
  const card = screen.getByRole("region", { name: /./ });
  expect(within(card).getByText("Queued")).toBeTruthy();
  expect(within(card).getByText(/since/)).toBeTruthy();
});

test("a finished loop counts its iterations, and what follows it stays at the top level", () => {
  seconds = 0;
  show([
    row("s0", "n_brief", 0),
    row("s1", "n_each", 0, { outputs: { count: "2", results: "[]" } }),
    row("s2", "n_sum", 1),
    row("s3", "n_sum", 2),
    row("s4", "n_wrap", 0),
  ]);
  expect(screen.getAllByText(/^Iteration \d/).map((s) => s.textContent)).toEqual(["Iteration 1 of 2", "Iteration 2 of 2"]);
  const wrap = screen.getByRole("region", { name: "Wrap up" });
  expect(wrap.closest("details")).toBeNull();
});

test("without the list's value the iterations are numbered without a total", () => {
  seconds = 0;
  show([row("s1", "n_each", 0, { status: "running" }), row("s2", "n_sum", 1, { status: "running", finishedAt: null })]);
  expect(screen.getAllByText(/^Iteration \d/).map((s) => s.textContent)).toEqual(["Iteration 1"]);
});

test("a step whose content retention removed says how many messages it had, and shows none", () => {
  const messages = ["m1", "m2"].map((id) => ({ id, runId: "run_1", stepRunId: "s0", role: "user", text: "", createdAt: new Date(2026, 10, 7) }));
  render(
    <RunSteps
      state={{ ...snapshot([row("s0", "n_brief", 0)]), run: { contentRemovedAt: new Date(2026, 11, 7) }, messages } as unknown as RunSnapshot}
      def={workflow()}
      agentNames={new Map()}
    />,
  );
  expect(screen.getByText("2 messages, removed by retention")).toBeTruthy();
  expect(screen.queryByText(/^Transcript/)).toBeNull();
});

test("a consult is not listed among a step's questions: the Consults section shows it", () => {
  seconds = 0;
  const q = (id: string, payload: unknown) =>
    ({ id, runId: "run_1", stepRunId: "s0", status: "pending", payload, answer: null }) as unknown as RunSnapshot["questions"][number];
  const consult = q("q1", { kind: "consult", agentId: "agent_2", question: "Which plan?" });
  const ask = q("q2", { kind: "choice", questions: [] });
  const withQuestions = (questions: RunSnapshot["questions"]) => (
    <RunSteps state={{ ...snapshot([row("s0", "n_brief", 0)]), questions }} def={workflow()} agentNames={new Map()} />
  );
  const { rerender } = render(withQuestions([consult, ask]));
  expect(screen.getByText("Questions (1)")).toBeTruthy();
  expect(screen.queryByText(/Which plan\?/)).toBeNull();
  rerender(withQuestions([consult]));
  expect(screen.queryByText(/Questions \(/)).toBeNull();
  expect(screen.queryByText(/Which plan\?/)).toBeNull();
});

test("the steps are in French: iterations, status, the running time and the fold titles", () => {
  seconds = 0;
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <RunSteps
        state={snapshot([
          row("s0", "n_brief", 0, { outputs: { items: '["a","b"]' } }),
          row("s1", "n_each", 0, { status: "running", finishedAt: null }),
          row("s2", "n_sum", 1, { status: "waiting", finishedAt: null }),
        ])}
        def={workflow()}
        agentNames={new Map()}
      />
    </I18nextProvider>,
  );
  expect(screen.getByText("Itération 1 sur 2")).toBeTruthy();
  expect(screen.getAllByText("Sorties").length).toBeGreaterThan(0);
  expect(screen.getAllByText(/toujours en cours/).length).toBeGreaterThan(0);
  expect(screen.getByText("En attente d’une réponse")).toBeTruthy();
});

test("a failure stored as a key shows in the page's language, a plain one from before as stored", () => {
  seconds = 0;
  const failed = (id: string, error: string) => row(id, "n_wrap", 0, { status: "failed", error });
  render(
    <I18nextProvider i18n={createI18n("fr")}>
      <RunSteps
        state={snapshot([failed("s1", stored("tools.fail.timeout", { host: "mcp.example.com" })), failed("s2", "The tool no longer exists")])}
        def={workflow()}
        agentNames={new Map()}
      />
    </I18nextProvider>,
  );
  expect(screen.getByText("mcp.example.com n’a pas répondu à temps.")).toBeTruthy();
  expect(screen.getByText("The tool no longer exists")).toBeTruthy();
});

test("a step's transcript is the chat's thread, read-only: the owner's words with their files, the tools used, the agent's formatted text", async () => {
  seconds = 0;
  const msg = (id: string, role: "user" | "assistant" | "tool", text: string, s: number, files?: { id: string; name: string }[]) =>
    ({
      id,
      runId: "run_1",
      stepRunId: "s0",
      role,
      text,
      createdAt: new Date(2026, 10, 7, 9, 1, s),
      ...(files ? { files } : {}),
    }) as unknown as RunSnapshot["messages"][number];
  const fetch = vi.spyOn(globalThis, "fetch");
  const messages = [
    msg("m1", "user", "Plan my day", 1, [{ id: "att_1", name: "agenda.pdf" }]),
    msg("m2", "tool", "Read agenda.pdf", 2),
    msg("m3", "assistant", "Here is **the plan**.\n\n![tracker](https://evil.example/pixel.png)\n\n[see](https://evil.example/page)", 3),
  ];
  const { container } = render(<RunSteps state={{ ...snapshot([row("s0", "n_brief", 0)]), messages }} def={workflow()} agentNames={new Map()} />);
  const fold = screen.getByText("Transcript (3)").closest("details")!;
  const items = within(fold).getAllByRole("listitem");
  // The tool's trace is the turn's work, folded into a line over the answer.
  expect(items).toHaveLength(2);
  expect(within(items[0]!).getByText("Plan my day")).toBeTruthy();
  expect(within(items[0]!).getByText("agenda.pdf")).toBeTruthy();
  expect(within(items[1]!).getByRole("button", { name: /^Worked for/ })).toBeTruthy();
  expect(within(items[1]!).queryByText("Read agenda.pdf")).toBeNull();
  expect((await within(items[1]!).findByText("the plan")).tagName).toBe("STRONG");
  // Agent text loads nothing: the remote image is not an <img>, the link is a button that names where it goes.
  expect(container.querySelector("img")).toBeNull();
  expect(items[1]!.querySelector("a[href]")).toBeNull();
  expect(within(items[0]!).getByRole("link", { name: "Download agenda.pdf" }).getAttribute("href")).toBe("/files/att_1");
  expect(within(items[1]!).getByText("[image not shown: tracker]")).toBeTruthy();
  expect(within(items[1]!).getByRole("button", { name: /see/ }).getAttribute("title")).toBe("https://evil.example/page");
  // Read-only: no composer.
  expect(within(fold).queryByRole("textbox")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test("a step shows which credential it runs on, and why a personal action is paused", () => {
  seconds = 0;
  show([
    row("s0", "n_brief", 0, { credential: "personal", paused: "worker", status: "running", finishedAt: null }),
    row("s1", "n_wrap", 0, { credential: "workspace" }),
  ]);
  const [personal, workspace] = screen.getAllByRole("region", { name: /./ });
  expect(within(personal!).getByText("Personal subscription")).toBeTruthy();
  expect(within(personal!).getByText("Paused: its worker is gone")).toBeTruthy();
  expect(within(workspace!).getByText("Workspace credential")).toBeTruthy();
  expect(within(workspace!).queryByText(/Paused/)).toBeNull();
});

test("a step waiting for linked Jobs or a time says so and until when, in a <time>, and once it is over that it queues", () => {
  seconds = 0;
  const until = "2026-07-01T09:00:00.000Z";
  show([
    row("s0", "n_brief", 0, { wait: { id: "wait_a", jobs: 2, until }, status: "waiting", finishedAt: null }),
    row("s1", "n_wrap", 0, { wait: { id: "wait_b", until }, status: "waiting", finishedAt: null }),
  ]);
  const [linked, time] = screen.getAllByRole("region", { name: /./ });
  expect(linked!.querySelector("time")!.closest("span")!.textContent).toMatch(/^Waiting for 2 linked Jobs · Until /);
  expect(time!.querySelector("time")!.closest("span")!.textContent).toMatch(/^Waiting until /);
  expect(time!.querySelector("time")!.getAttribute("datetime")).toBe(until);
  // Nobody here may stop it: the line, no buttons.
  expect(screen.queryByRole("button", { name: "Go on now" })).toBeNull();
  // An event or a row: no table, row or trigger named, which the reader may not be able to open.
  cleanup();
  show([
    row("s0", "n_brief", 0, { wait: { id: "wait_e", kind: "event", until }, status: "waiting", finishedAt: null }),
    row("s1", "n_wrap", 0, { wait: { id: "wait_r", kind: "row", until }, status: "waiting", finishedAt: null }),
  ]);
  const [event, changed] = screen.getAllByRole("region", { name: /./ });
  expect(event!.querySelector("time")!.closest("span")!.textContent).toMatch(/^Waiting for an event · Until /);
  expect(changed!.querySelector("time")!.closest("span")!.textContent).toMatch(/^Waiting for a row to change · Until /);
  // A pull request: its number, which its agent named.
  cleanup();
  show([row("s0", "n_brief", 0, { wait: { id: "wait_p", kind: "pull_request", pullRequest: 7, on: "checks", until }, status: "waiting", finishedAt: null })]);
  expect(screen.getByRole("region", { name: /./ }).querySelector("time")!.closest("span")!.textContent).toMatch(
    /^Waiting for the checks on pull request #7 · Until /,
  );
  cleanup();
  show([row("s0", "n_brief", 0, { wait: { id: "wait_p", kind: "pull_request", pullRequest: 7, on: "merged", until }, status: "waiting", finishedAt: null })]);
  expect(screen.getByRole("region", { name: /./ }).querySelector("time")!.closest("span")!.textContent).toMatch(
    /^Waiting for pull request #7 to merge · Until /,
  );
  cleanup();
  show([row("s0", "n_brief", 0, { waitOver: true, queuedAt: new Date(), status: "waiting", finishedAt: null })]);
  expect(screen.getByText("The wait is over. Waiting in the queue for a place to go on.")).toBeTruthy();
  cleanup();
  show([row("s0", "n_brief", 0, { waitOver: "timedOut", queuedAt: new Date(), status: "waiting", finishedAt: null })]);
  expect(screen.getByText("The deadline passed. Waiting in the queue for a place to go on.")).toBeTruthy();
});

test("Go on now on a workflow's wait step with an Else says which path it takes: Else for a row, Then for a time", () => {
  const waitDef = (waitFor: "row" | "time"): WorkflowDef => {
    let def = defaultWorkflowDef("n_brief");
    def = addStep(def, { after: "n_brief" }, "n_wait", "wait");
    def = addStep(def, { after: "n_wait", branch: "else" }, "n_late", "agent");
    return waitFor === "row"
      ? def
      : {
          ...def,
          steps: def.steps.map((s) =>
            s.id === "n_wait" ? { id: s.id, key: s.key, type: "wait", name: s.name, waitFor, at: { type: "value", value: "" } } : s,
          ),
        };
  };
  const until = "2026-07-01T09:00:00.000Z";
  const steps = [row("s1", "n_wait", 0, { wait: { id: "wait_r", kind: "row", until }, status: "waiting", finishedAt: null })];
  const client = new QueryClient();
  const mount = (def: WorkflowDef, waiting = steps) =>
    render(
      <QueryClientProvider client={client}>
        <RunSteps state={snapshot(waiting)} def={def} agentNames={new Map()} canAct />
      </QueryClientProvider>,
    );
  mount(waitDef("row"));
  const hint = screen.getByText("Goes on the “Else” path, as if what it waits for didn’t happen.");
  expect(screen.getByRole("button", { name: "Go on now" }).getAttribute("aria-describedby")).toBe(hint.id);
  cleanup();
  mount(waitDef("time"), [row("s1", "n_wait", 0, { wait: { id: "wait_t", until }, status: "waiting", finishedAt: null })]);
  expect(screen.getByText("Goes on the “Then” path.")).toBeTruthy();
  cleanup();
  // No Else: nothing to tell apart.
  mount({ ...waitDef("row"), edges: waitDef("row").edges.filter((e) => e.branch !== "else") });
  expect(screen.getByRole("button", { name: "Go on now" }).getAttribute("aria-describedby")).toBeNull();
  expect(screen.queryByText(/Goes on the/)).toBeNull();
});

test("a step held at a budget says whose, and promises no reset when its call needs more than that whole budget", () => {
  seconds = 0;
  show([
    row("s0", "n_brief", 0, { paused: "budget", status: "running", finishedAt: null }),
    row("s1", "n_wrap", 0, { paused: "budget", pausedBy: { scope: "agent", period: "day", name: "Writer" }, status: "running", finishedAt: null }),
  ]);
  const [workspace, agent] = screen.getAllByRole("region", { name: /./ });
  expect(within(workspace!).getByText("Paused: the workspace reached its monthly budget")).toBeTruthy();
  expect(within(agent!).getByText("Paused: Writer's daily budget is reached; it goes on at midnight")).toBeTruthy();
  cleanup();
  show([
    row("s0", "n_brief", 0, { paused: "budget", pausedBy: { scope: "agent", period: "day", name: "Stem", never: true }, status: "running", finishedAt: null }),
    row("s1", "n_wrap", 0, { paused: "budget", pausedBy: { scope: "workspace", period: "month", never: true }, status: "running", finishedAt: null }),
  ]);
  const [stem, whole] = screen.getAllByRole("region", { name: /./ });
  expect(within(stem!).getByText("Paused: this call needs more than Stem's whole daily budget; it goes on once that budget is raised")).toBeTruthy();
  expect(
    within(whole!).getByText("Paused: this call needs more than the workspace's whole monthly budget; it goes on once that budget is raised"),
  ).toBeTruthy();
});

const held = (over: Partial<Step> = {}) =>
  row("s0", "n_brief", 0, {
    paused: "planLimit",
    plan: { harness: "claude-code", window: "10080:Opus", until: "2026-12-26T09:30:00.000Z" },
    status: "running",
    finishedAt: null,
    ...over,
  });

test("a step held at its subscriber's own plan limit tells them which window, their limit and when it goes on", () => {
  seconds = 0;
  render(<RunSteps state={snapshot([held()])} def={workflow()} agentNames={new Map()} own={{ "claude-code": { "10080:Opus": 80, "300": 50 } }} />);
  const line = screen.getByRole("status").textContent;
  expect(line).toMatch(
    /^Waiting: your Claude subscription's Weekly · Opus window is past the 80% you set\. It goes on at \w{3}, \w+ \d+, [^,]+, or when you raise the limit\.$/,
  );
});

test("anyone else who opens a plan-limit hold reads no figure, only that it is its owner's limit", () => {
  seconds = 0;
  const { rerender } = render(<RunSteps state={snapshot([held()])} def={workflow()} agentNames={new Map()} />);
  const other = screen.getByRole("status").textContent;
  expect(other).toMatch(/^Waiting: its owner's subscription limit\. It goes on by \w{3}, /);
  expect(other).not.toMatch(/%|Opus|Claude/);
  // Another person's own limits don't name this one's: no figure either.
  rerender(<RunSteps state={snapshot([held()])} def={workflow()} agentNames={new Map()} own={{ codex: { "300": 50 } }} />);
  expect(screen.getByRole("status").textContent).toBe(other);
});

test("a personal step lists the native plugins its session got; a workspace step doesn't", () => {
  seconds = 0;
  show([
    row("s0", "n_brief", 0, { credential: "personal", nativePlugins: ["Forge", "Notes"] }),
    row("s1", "n_wrap", 0, { credential: "workspace", nativePlugins: ["Forge"] }),
    row("s2", "n_end", 0, { credential: "personal" }),
  ]);
  const [personal, workspace, none] = screen.getAllByRole("region", { name: /./ });
  expect(within(personal!).getByText("Native plugins: Forge, Notes")).toBeTruthy();
  expect(within(workspace!).queryByText(/Native plugins/)).toBeNull();
  expect(within(none!).queryByText(/Native plugins/)).toBeNull();
});

test("a cloud step shows its model tokens; a step without any doesn't", () => {
  seconds = 0;
  show([row("s0", "n_brief", 0, { usage: { input: 12_345, output: 678, cacheRead: 10_000, cacheWrite: 90 } }), row("s1", "n_wrap", 0)]);
  const [cloud, other] = screen.getAllByRole("region", { name: /./ });
  expect(within(cloud!).getByText("Model tokens: 12,345 in, 678 out · cache: 10,000 read, 90 written")).toBeTruthy();
  expect(within(other!).queryByText(/Model tokens/)).toBeNull();
});

test("a step shows its transcript open, then its system prompt, its first message and its outputs, closed", () => {
  seconds = 0;
  const messages = [{ id: "m1", runId: "run_1", stepRunId: "s0", role: "assistant", text: "Done", createdAt: new Date(2026, 10, 7) }];
  const steps = [row("s0", "n_brief", 0, { prompt: "Sort the mail.", outputs: { summary: "A" } })];
  const { container } = render(
    <RunSteps
      state={{ ...snapshot(steps), messages } as unknown as RunSnapshot}
      def={workflow()}
      agentNames={new Map()}
      systemPrompts={new Map([["s0", "Answer briefly."]])}
    />,
  );
  const folds = [...container.querySelectorAll("details")].map((d) => [d.querySelector("summary")!.textContent, d.open]);
  expect(folds).toEqual([
    ["Transcript (1)", true],
    ["System prompt", false],
    ["First message", false],
    ["Outputs", false],
  ]);
  expect(screen.getByText("Answer briefly.")).toBeTruthy();
});

test("a chat's step, whose person writes its first message, has no empty section", () => {
  seconds = 0;
  show([row("s0", "n_brief", 0, { prompt: "" })]);
  expect(screen.queryByText("First message")).toBeNull();
  // Nor instructions when none are told.
  expect(screen.queryByText("System prompt")).toBeNull();
});

test("a step whose instructions are no longer told says so in one line", () => {
  seconds = 0;
  render(<RunSteps state={snapshot([row("s0", "n_brief", 0)])} def={workflow()} agentNames={new Map()} systemPrompts={new Map([["s0", null]])} />);
  expect(screen.getByText(/^System prompt: no longer kept/)).toBeTruthy();
});

test("a step names each model that answered it, between its cost and its tokens", () => {
  seconds = 0;
  const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 };
  render(
    <RunSteps
      state={snapshot([row("s0", "n_brief", 0, { usage }), row("s1", "n_wrap", 0)])}
      def={workflow()}
      agentNames={new Map()}
      spend={new Map([["s0", { stepRunId: "s0", spend: { estimatedMicros: 190_000, subscriptionMicros: 0 }, sizeEstimated: false }]])}
      models={[
        { stepRunId: "s0", model: "model-large" },
        { stepRunId: "s0", model: "model-small" },
        { stepRunId: "s1", model: "model-large" },
      ]}
    />,
  );
  const [first, second] = screen.getAllByRole("region", { name: /./ });
  const models = within(first!).getByText("Models: model-large, model-small");
  expect(models.previousElementSibling?.textContent).toContain("Estimated cost: $0.19");
  expect(models.nextElementSibling?.textContent).toContain("Model tokens: 10 in");
  expect(within(second!).getByText("Model: model-large")).toBeTruthy();
});

test("a step's question waiting for its subscriber shows the consent prompt, open", () => {
  seconds = 0;
  const waiting = {
    id: "q1",
    runId: "run_1",
    stepRunId: "s0",
    status: "answered",
    payload: { kind: "choice", questions: [] },
    answer: { kind: "choice", answers: {} },
    consent: "awaiting",
    yoursToConsent: true,
  } as unknown as RunSnapshot["questions"][number];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunSteps state={{ ...snapshot([row("s0", "n_brief", 0)]), questions: [waiting] }} def={workflow()} agentNames={new Map()} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("button", { name: "Continue with this answer" })).toBeTruthy();
  expect((screen.getByText("Questions (1)").closest("details") as HTMLDetailsElement).open).toBe(true);
});

test("a step's amount by kind comes before its tokens, with its size estimate, and never the subscription-use line", () => {
  const spend = new Map([
    ["s0", { stepRunId: "s0", spend: { estimatedMicros: 190_000, subscriptionMicros: 0 }, sizeEstimated: true }],
    ["s1", { stepRunId: "s1", spend: { estimatedMicros: 0, subscriptionMicros: 190_000 }, sizeEstimated: false }],
    ["s2", { stepRunId: "s2", spend: { estimatedMicros: 100_000, subscriptionMicros: 90_000 }, sizeEstimated: false }],
  ]);
  const usage = { input: 412_300, output: 3_940, cacheRead: 0, cacheWrite: 0 };
  render(
    <RunSteps
      state={snapshot([row("s0", "n_brief", 0, { usage }), row("s1", "n_wrap", 0), row("s2", "n_each", 0)])}
      def={workflow()}
      agentNames={new Map()}
      spend={spend}
    />,
  );
  const estimated = screen.getByText("Estimated cost: $0.19 · Estimated from size");
  expect(estimated.nextElementSibling?.textContent).toContain("Model tokens: 412,300 in");
  expect(screen.getByText("Subscription use: $0.19")).toBeTruthy();
  expect(screen.getByText("$0.19 · $0.10 estimated, $0.09 subscription use")).toBeTruthy();
  expect(screen.queryByText(/It isn't charged/)).toBeNull();
});

test("a workflow run's paused step says each limit holding it and when it goes on, read at use", () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const held = new Map([
    [
      "s0",
      [
        {
          scope: "agent" as const,
          period: "day" as const,
          name: "Writer",
          cents: 1_000,
          resetsAt: new Date(2026, 10, 30),
          never: false,
          chosen: null,
          id: null,
          waiting: NO_WORK,
        },
        {
          scope: "trigger" as const,
          period: "month" as const,
          name: "New mail",
          cents: 4_000,
          resetsAt: new Date(2026, 11, 1),
          never: false,
          chosen: null,
          id: null,
          waiting: NO_WORK,
        },
      ],
    ],
  ]);
  const paused = row("s0", "n_wrap", 0, { status: "running", finishedAt: null, paused: "budget", pausedBy: { scope: "agent", period: "day", name: "Writer" } });
  const { rerender } = render(
    <RunSteps
      state={{ ...snapshot([paused]), run: { source: "workflow" } } as never}
      def={workflow()}
      agentNames={new Map()}
      held={held}
      zone={zone}
      manages
    />,
  );
  const status = screen.getByRole("status");
  expect(status.textContent).toBe(
    "Paused: Writer reached its daily budget ($10).Paused: its trigger New mail reached its monthly budget ($40).It goes on from December 1, or as soon as a manager lets the budget spend more.",
  );
  // A Job's step leaves it to the page's header.
  rerender(<RunSteps state={{ ...snapshot([paused]), run: { source: "agent" } } as never} def={workflow()} agentNames={new Map()} held={held} zone={zone} />);
  expect(screen.queryByRole("status")).toBeNull();
});

test("a step held at the limit on a runner's login says it is the workspace's, never the reader's own nor its owner's", () => {
  seconds = 0;
  const step = held({ credential: "workspace", plan: { harness: "codex", window: "300", until: "2026-12-26T09:30:00.000Z" } });
  render(<RunSteps state={snapshot([step])} def={workflow()} agentNames={new Map()} own={{ codex: { "300": 50 } }} />);
  expect(screen.getByRole("status").textContent).toMatch(
    /^Waiting: the 5-hour window of this runner's ChatGPT login is past the share a manager set\. It goes on at \w{3}, .+, or when a manager raises the limit\.$/,
  );
});

test("a step says which calls ran within their limits and which one refused, and shows no question for a prompt a limit answered", () => {
  const step = row("s1", "n_wrap", 0);
  const at = new Date(2026, 10, 7, 9, 0, 0);
  const said = (id: string, result: object | null) => ({
    id,
    runId: "run_1",
    stepRunId: "s1",
    role: "tool",
    text: "Bank pay",
    createdAt: at,
    ...(result ? { result } : {}),
  });
  const rule = { argument: "to", operator: "endsWith", value: "@example.com" };
  const prompt = { id: "q1", stepRunId: "s1", payload: { kind: "permission", toolName: "pay", input: {} }, status: "answered", refusedByLimit: true };
  const state = {
    ...snapshot([step]),
    messages: [said("m1", null), said("m2", { kind: "limit", outcome: "allowed" }), said("m3", null), said("m4", { kind: "limit", outcome: "refused", rule })],
    questions: [prompt],
  } as unknown as RunSnapshot;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunSteps state={state} def={workflow()} agentNames={new Map()} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Worked for/ }));
  expect(screen.getByText("Ran without asking: within your limits.")).toBeTruthy();
  expect(screen.getByText("Refused by a limit: never when to ends with @example.com.")).toBeTruthy();
  // Two calls, whatever is said of them.
  expect(screen.getByText(/2 other tools|2 tools/)).toBeTruthy();
  expect(screen.queryByText(/^Questions/)).toBeNull();
});

/** A pending item of step s0 that waits on `waitsFor` (someone else than the reader), or on the reader when absent. */
function itemOf(over: Record<string, unknown>) {
  return {
    id: "q1",
    runId: "run_1",
    stepRunId: "s0",
    status: "pending",
    payload: { kind: "permission", toolName: "Bash", input: {} },
    answer: null,
    ...over,
  } as unknown as RunSnapshot["questions"][number];
}
function showItems(questions: RunSnapshot["questions"], manages = true, movable = true) {
  const client = new QueryClient();
  const page = (questions: RunSnapshot["questions"]) => (
    <QueryClientProvider client={client}>
      <RunSteps
        state={{ ...snapshot([row("s0", "n_brief", 0)]), questions }}
        def={workflow()}
        agentNames={new Map()}
        peopleNames={
          new Map([
            ["u_lea", "Lea"],
            ["u_alex", "Alex"],
            ["u_noor", "Noor"],
          ])
        }
        manages={manages}
        movable={movable}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(page(questions));
  /** The Job's stream says the questions are now these. */
  return (now: RunSnapshot["questions"]) => rerender(page(now));
}

test("an item at hop 0 that nobody moved is asked of the person who started it", () => {
  showItems([itemOf({ waitsFor: "u_lea", escalation: { addresseeId: "u_lea", hop: 0 } })]);
  expect(screen.getByText("Asked of Lea, who started it")).toBeTruthy();
});

test("a passed item says where it is now, and no longer who started it", () => {
  showItems([itemOf({ waitsFor: "u_alex", escalation: { addresseeId: "u_alex", hop: 0, reason: "passed", by: "Lea" } })]);
  expect(screen.getByText("Asked of Alex")).toBeTruthy();
  expect(screen.getByText("Passed by Lea to Alex")).toBeTruthy();
  expect(screen.queryByText(/who started it/)).toBeNull();
});

test("a taken over item says who took it over, a former member when they have left", () => {
  showItems([itemOf({ waitsFor: "u_noor", escalation: { addresseeId: "u_noor", hop: 0, reason: "taken", by: "Noor" } })]);
  expect(screen.getByText("Taken over by Noor")).toBeTruthy();
  cleanup();
  showItems([itemOf({ waitsFor: "u_noor", escalation: { addresseeId: "u_noor", hop: 0, reason: "taken", by: null } })]);
  expect(screen.getByText("Taken over by a former member")).toBeTruthy();
});

test("a manager sees since when an item waits on someone, with Take over once the server accepts, and the line alone before", async () => {
  const since = new Date("2026-11-05T09:00:00Z");
  showItems([itemOf({ waitsFor: "u_lea", waitingSince: since, takeOver: false, escalation: { addresseeId: "u_lea", hop: 0 } })]);
  expect(screen.getByText(/^Waiting on Lea since /)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "More for this item" })).toBeNull();
  cleanup();
  showItems([itemOf({ waitsFor: "u_lea", waitingSince: since, takeOver: true, escalation: { addresseeId: "u_lea", hop: 0 } })]);
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  expect(await screen.findByRole("menuitem", { name: "Take over" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Pass to…" })).toBeNull();
  cleanup();
  // Not a manager: nothing about it.
  showItems([itemOf({ waitsFor: "u_lea", waitingSince: since, takeOver: false })], false);
  expect(screen.queryByText(/^Waiting on/)).toBeNull();
});

test("an item that waits on the reader offers Pass to…", async () => {
  showItems([itemOf({ escalation: { addresseeId: "u_me", hop: 0 } })]);
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  expect(await screen.findByRole("menuitem", { name: "Pass to…" })).toBeTruthy();
});

test("what a manager is told of an item that waits on someone is open, not behind its fold", () => {
  showItems([itemOf({ waitsFor: "u_lea", waitingSince: new Date("2026-11-05T09:00:00Z"), takeOver: false })]);
  expect((screen.getByText("Questions (1)").closest("details") as HTMLDetailsElement).open).toBe(true);
});

test("on a tab of another workspace, whose people the page can't name, nobody is said to keep an item waiting", () => {
  showItems([itemOf({ waitsFor: "u_other", waitingSince: new Date("2026-11-05T09:00:00Z"), takeOver: true })], true, false);
  expect(screen.queryByText(/^Waiting on/)).toBeNull();
  expect(screen.queryByText(/former member/)).toBeNull();
});

/** Passes the item shown to Alex, up to the press that sends it. */
async function passToAlex() {
  await userEvent.click(screen.getByRole("button", { name: "More for this item" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Pass to…" }));
  await userEvent.click(await screen.findByRole("option", { name: "Alex, Member" }));
  await userEvent.click(screen.getByRole("button", { name: "Pass to Alex" }));
}
const mine = itemOf({ escalation: { addresseeId: "u_me", hop: 0 } });
const alexs = itemOf({ waitsFor: "u_alex", escalation: { addresseeId: "u_alex", hop: 0, reason: "passed", by: "Lea" } });

test.each(["the reply", "the Job's stream"])(
  "a member who passes their item reads so out of the fold that closes, with focus on the line, when %s comes first",
  async (first) => {
    fake.questions.receivers.mockResolvedValue([{ id: "u_alex", name: "Alex", role: "member" }]);
    let reply!: () => void;
    fake.questions.pass.mockReturnValue(new Promise<undefined>((resolve) => (reply = () => resolve(undefined))));
    const stream = showItems([mine], false);
    await passToAlex();
    if (first === "the reply") {
      await act(async () => reply());
      await screen.findByText("Passed to Alex.");
      stream([alexs]);
    } else {
      stream([alexs]);
      // The menu's focus has settled once its dialog went with the item.
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      await act(async () => reply());
    }
    const line = await screen.findByText("Passed to Alex.");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.closest("details")).toBeNull();
    expect((screen.getByText("Questions (1)").closest("details") as HTMLDetailsElement).open).toBe(false);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(document.activeElement).toBe(line);
  },
);

test("the line says the last thing that happened: a pass after an item that was answered meanwhile", async () => {
  fake.questions.receivers.mockResolvedValue([{ id: "u_alex", name: "Alex", role: "member" }]);
  fake.questions.pass.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "CONFLICT" })).mockResolvedValue(undefined);
  showItems([mine], false);
  await passToAlex();
  const line = await screen.findByText("This item was already answered, or it moved to someone else.");
  await waitFor(() => expect(document.activeElement).toBe(line));
  await passToAlex();
  await waitFor(() => expect(line.textContent).toBe("Passed to Alex."));
});
