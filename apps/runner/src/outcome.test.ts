import { type Answer, type HarnessEvent, type QuestionPayload, TOOL_TEXTS } from "@dispand/runner-protocol";
import { expect, test, vi } from "vitest";
import { requestApproval, sessionOutcome } from "./outcome.ts";

test("a chat with no expected outputs accepts completion without asking the owner", async () => {
  const events: HarnessEvent[] = [];
  const ask = vi.fn();
  const finish = vi.fn();
  const outcome = sessionOutcome({ interactive: true, expectedOutputs: [] }, { emit: (event) => events.push(event), ask, finish, say: vi.fn() });
  expect(await outcome.submit({}, new AbortController().signal)).toBe("confirmed");
  expect(ask).not.toHaveBeenCalled();
  expect(events).toEqual([{ type: "outputs-accepted", values: {} }]);
  outcome.turnEnded({ text: "Done.", interrupted: false, queued: false });
  expect(finish).toHaveBeenCalledWith({ type: "result", text: "Done." });
});

test("a workflow chat with outputs still asks for confirmation", async () => {
  const ask = vi.fn().mockResolvedValue({ kind: "confirm-outputs", confirmed: true });
  const emit = vi.fn();
  const outcome = sessionOutcome({ interactive: true, expectedOutputs: [{ name: "summary", type: "string" }] }, { emit, ask, finish: vi.fn(), say: vi.fn() });
  await outcome.submit({ summary: "Ready." }, new AbortController().signal);
  expect(ask).toHaveBeenCalledWith({ kind: "confirm-outputs", values: { summary: "Ready." } }, expect.any(AbortSignal));
  expect(emit).toHaveBeenCalledWith({ type: "outputs-accepted", values: { summary: "Ready." } });
});

const asking = () => {
  const asked: QuestionPayload[] = [];
  const ask = async (payload: QuestionPayload): Promise<Answer> => (asked.push(payload), { kind: "permission", decision: "allow" });
  return { asked, ask };
};

test("request_approval carries a proposal's id with the question, next to the agent's words", async () => {
  const { asked, ask } = asking();
  expect(await requestApproval(ask, { message: "May I add a clerk?", proposal: "prop_01ABC" })).toMatchObject({ ok: true, approved: true });
  expect(await requestApproval(ask, { message: "Just words?" })).toMatchObject({ ok: true, approved: true });
  expect(asked.map((q) => (q as { input: unknown }).input)).toEqual([{ message: "May I add a clerk?", proposal: "prop_01ABC" }, { message: "Just words?" }]);
});

test("a proposal that isn't an id is a bad call, not a request without one: the owner is never asked words in its place", async () => {
  const { asked, ask } = asking();
  for (const proposal of [42, "", "has space", "x".repeat(65), { id: "prop_1" }, null]) {
    const outcome = await requestApproval(ask, { message: "May I?", proposal });
    expect(outcome).toMatchObject({ ok: false, approved: false });
    expect(outcome.text).toMatch(/proposal/);
  }
  expect(asked).toEqual([]);
});

test("outcome › a held turn ends held, never with an error or a reminder; with outputs accepted it is the result", async () => {
  for (const interactive of [false, true]) {
    const emitted: HarnessEvent[] = [];
    const finished: HarnessEvent[] = [];
    const said: string[] = [];
    const outcome = sessionOutcome(
      { expectedOutputs: [{ name: "summary", type: "string" }], interactive },
      { emit: (e) => emitted.push(e), ask: async () => null, finish: (e) => finished.push(e), say: (t) => said.push(t) },
    );
    outcome.turnEnded({ interrupted: true, held: true, text: "", queued: false, error: "aborted" });
    expect(emitted).toEqual([{ type: "turn-end", held: true }]);
    // A turn the CLI still has to cut comes first: held once it ends.
    outcome.turnEnded({ interrupted: true, held: true, text: "", queued: true });
    expect([finished, said, emitted.length]).toEqual([[], [], 1]);
  }
  const finished: HarnessEvent[] = [];
  const outcome = sessionOutcome(
    { expectedOutputs: [], interactive: false },
    { emit: () => {}, ask: async () => null, finish: (e) => finished.push(e), say: () => {} },
  );
  await outcome.submit({}, new AbortController().signal);
  outcome.turnEnded({ interrupted: true, held: true, text: "Done", queued: false });
  expect(finished).toEqual([{ type: "result", text: "Done" }]);
});

test("unattended, outputs accepted while background work runs are handed back with the session's result, which would end that work", async () => {
  const events: HarnessEvent[] = [];
  let working = true;
  const outcome = sessionOutcome(
    { expectedOutputs: [{ name: "summary", type: "string" }], interactive: false },
    { emit: (e) => events.push(e), ask: async () => null, finish: (e) => events.push(e), say: () => {}, working: () => working },
  );
  expect(await outcome.submit({ summary: "Short" }, new AbortController().signal)).toBe(TOOL_TEXTS.confirmed);
  expect(events).toEqual([]);
  working = false;
  outcome.turnEnded({ interrupted: false, text: "Done", queued: false });
  expect(events).toEqual([
    { type: "outputs-accepted", values: { summary: "Short" } },
    { type: "result", text: "Done" },
  ]);
});

test("unattended, outputs submitted again once background work has ended replace those that waited", async () => {
  const events: HarnessEvent[] = [];
  let working = true;
  const outcome = sessionOutcome(
    { expectedOutputs: [{ name: "summary", type: "string" }], interactive: false },
    { emit: (e) => events.push(e), ask: async () => null, finish: (e) => events.push(e), say: () => {}, working: () => working },
  );
  await outcome.submit({ summary: "First" }, new AbortController().signal);
  working = false;
  await outcome.submit({ summary: "Second" }, new AbortController().signal);
  outcome.turnEnded({ interrupted: false, text: "Done", queued: false });
  expect(events).toEqual([
    { type: "outputs-accepted", values: { summary: "Second" } },
    { type: "result", text: "Done" },
  ]);
});
