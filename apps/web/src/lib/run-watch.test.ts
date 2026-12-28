// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "./run-state.ts";

vi.mock("./api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
const { MAX_RUN_STREAMS, POLL_MS, READ_WAIT_MS, STREAM_WAIT_MS, refreshRun, useRun, useRunWatch } = await import("./run-watch.ts");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const at = new Date(0);
const snap = (id: string): RunSnapshot => ({
  run: {
    id,
    source: "workflow" as const,
    workflowId: "wf",
    agentId: null,
    deletedAgentName: null,
    triggerId: null,
    version: 1,
    status: "running",
    trigger: { type: "manual" },
    error: null,
    createdAt: at,
    finishedAt: null,
  },
  steps: [],
  messages: [],
  questions: [],
  queue: [],
});

const question = (given: Partial<RunSnapshot["questions"][number]>): RunSnapshot["questions"][number] => ({
  id: "q1",
  runId: "run_1",
  stepRunId: null,
  placement: "chat",
  status: "pending",
  payload: { kind: "confirm-outputs", values: {} },
  answer: null,
  proposal: null,
  about: null,
  proposalId: null,
  publish: null,
  rootId: null,
  createdAt: at,
  ...given,
});

/** A stream that sends its run's snapshot, then stays open until aborted. */
function openStreams() {
  fake.runs.stream.mockImplementation(async ({ runId }, options) =>
    (async function* () {
      const signal = options!.signal!;
      yield { type: "snapshot" as const, ...snap(runId) };
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    })(),
  );
  fake.runs.get.mockImplementation(async ({ runId }: { runId: string }) => snap(runId));
}

test("a stale action refresh cannot overwrite a newer streamed snapshot", async () => {
  let emit!: () => void;
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      const signal = options!.signal!;
      yield { type: "snapshot" as const, ...snap("run_a") };
      await new Promise<void>((resolve) => {
        emit = resolve;
      });
      yield { type: "snapshot" as const, ...snap("run_a"), run: { ...snap("run_a").run, version: 3 } };
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
    })(),
  );
  const hook = renderHook(() => useRun("run_a"));
  await waitFor(() => expect(hook.result.current?.run.version).toBe(1));
  let resolve!: (value: RunSnapshot) => void;
  fake.runs.get.mockImplementation(
    () =>
      new Promise<RunSnapshot>((yes) => {
        resolve = yes;
      }),
  );
  const refresh = refreshRun("run_a");
  await act(async () => emit());
  await waitFor(() => expect(hook.result.current?.run.version).toBe(3));
  await act(async () => {
    resolve({ ...snap("run_a"), run: { ...snap("run_a").run, version: 2 } });
    await refresh;
  });
  expect(hook.result.current?.run.version).toBe(3);
});

test("an answer awaiting consent is marked the reader's even when an event lands while it is read", async () => {
  const q = question({ runId: "run_a", stepRunId: "s1", status: "answered", consent: "awaiting" });
  let emit!: () => void;
  let resolve!: (value: RunSnapshot) => void;
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      const signal = options!.signal!;
      yield { type: "snapshot" as const, ...snap("run_a") };
      await new Promise<void>((yes) => {
        emit = yes;
      });
      fake.runs.get.mockImplementation(
        () =>
          new Promise((yes) => {
            resolve = yes;
          }),
      );
      yield { type: "question" as const, question: q };
      // Another change comes in while the read is out.
      await new Promise<void>((yes) => {
        emit = yes;
      });
      yield { type: "run" as const, run: { ...snap("run_a").run, version: 2 } };
      await new Promise((yes) => signal.addEventListener("abort", yes));
    })(),
  );
  const hook = renderHook(() => useRun("run_a"));
  await waitFor(() => expect(hook.result.current?.run.id).toBe("run_a"));
  await act(async () => emit());
  await waitFor(() => expect(hook.result.current?.questions).toHaveLength(1));
  expect(hook.result.current?.questions[0]).not.toHaveProperty("yoursToConsent");
  await act(async () => emit());
  await waitFor(() => expect(hook.result.current?.run.version).toBe(2));
  await act(async () => resolve({ ...snap("run_a"), questions: [{ ...q, yoursToConsent: true }] }));
  await waitFor(() => expect(hook.result.current?.questions[0]).toHaveProperty("yoursToConsent", true));
  expect(hook.result.current?.run.version).toBe(2);
});

test("widgets showing one run share its stream", async () => {
  openStreams();
  const a = renderHook(() => useRun("run_a"));
  const b = renderHook(() => useRun("run_a"));
  await waitFor(() => expect(b.result.current?.run.id).toBe("run_a"));
  expect(a.result.current?.run.id).toBe("run_a");
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
});

test(`past ${MAX_RUN_STREAMS} runs, the others are polled instead of holding a connection`, async () => {
  openStreams();
  const ids = Array.from({ length: MAX_RUN_STREAMS + 2 }, (_, i) => `run_${i}`);
  const hooks = ids.map((id) => renderHook(() => useRun(id)));
  await waitFor(() => hooks.forEach((h, i) => expect(h.result.current?.run.id).toBe(ids[i])));
  expect(fake.runs.stream).toHaveBeenCalledTimes(MAX_RUN_STREAMS);
  expect(fake.runs.get).toHaveBeenCalledTimes(2);
  // Unmounting a streamed run frees its connection for the next poll.
  hooks[0]!.unmount();
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(MAX_RUN_STREAMS + 1));
});

test("a run that ends is read once more, so its last changes (an expired question) are not missed", async () => {
  const over = { ...snap("run_x"), run: { ...snap("run_x").run, status: "failed" as const } };
  const pending = question({ runId: "run_x", stepRunId: "s" });
  fake.runs.stream.mockImplementation(async () =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap("run_x"), questions: [pending] };
      // The run's failure arrives; the question's expiry, of the same commit, is still to come.
      yield { type: "run" as const, run: over.run };
    })(),
  );
  fake.runs.get.mockResolvedValue({ ...over, questions: [{ ...pending, status: "expired" as const }] });
  const hook = renderHook(() => useRun("run_x"));
  await waitFor(() => expect(hook.result.current?.questions[0]?.status).toBe("expired"));
  expect(fake.runs.get).toHaveBeenCalledTimes(1);
});

test("a stream held back on the way (a buffering proxy) gives way to polling, so the run still shows", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fake.runs.stream.mockImplementation(async (_, options) =>
    (async function* () {
      const signal = options!.signal!;
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      yield { type: "snapshot" as const, ...snap("run_h") };
    })(),
  );
  fake.runs.get.mockImplementation(async () => snap("run_h"));
  const interrupted: boolean[] = [];
  const hook = renderHook(() => {
    const value = useRunWatch("run_h");
    interrupted.push(value.interrupted);
    return value;
  });
  await vi.advanceTimersByTimeAsync(STREAM_WAIT_MS);
  await waitFor(() => expect(hook.result.current.state?.run.id).toBe("run_h"));
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
  // Polling works, so the person never sees "reconnecting".
  expect(interrupted).not.toContain(true);
});

test("an active stream that closes keeps its last state and reconnects for both subscribers", async () => {
  vi.useFakeTimers();
  openStreams();
  fake.runs.stream.mockImplementationOnce(async () =>
    (async function* () {
      yield { type: "snapshot", ...snap("run_a") };
    })(),
  );
  const a = renderHook(() => useRunWatch("run_a"));
  const b = renderHook(() => useRunWatch("run_a"));
  await act(async () => {});
  expect(a.result.current).toEqual({ state: snap("run_a"), interrupted: true, syncedAt: Date.now(), unavailable: false });
  expect(b.result.current).toBe(a.result.current);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(a.result.current.interrupted).toBe(false);
  expect(b.result.current).toBe(a.result.current);
  await act(() => vi.advanceTimersByTimeAsync(STREAM_WAIT_MS * 2));
  expect(a.result.current.interrupted).toBe(false);
  expect(fake.runs.stream).toHaveBeenCalledTimes(2);
  expect(fake.runs.get).not.toHaveBeenCalled();
});

test("a run switch never renders the previous run's interruption, even before the first snapshot", async () => {
  vi.useFakeTimers();
  openStreams();
  fake.runs.stream.mockRejectedValueOnce(new Error("offline"));
  const renders: boolean[] = [];
  const hook = renderHook(
    ({ id }) => {
      const value = useRunWatch(id);
      if (id === "run_b") renders.push(value.interrupted);
      return value;
    },
    { initialProps: { id: "run_a" } },
  );
  await act(async () => {});
  expect(hook.result.current).toEqual({ state: null, interrupted: true, syncedAt: null, unavailable: false });
  hook.rerender({ id: "run_b" });
  await act(async () => {});
  expect(hook.result.current.state?.run.id).toBe("run_b");
  expect(renders).not.toContain(true);
});

test("a buffered stream recovers from a failed poll when a read succeeds", async () => {
  vi.useFakeTimers();
  fake.runs.stream.mockImplementation(async (_, options) =>
    (async function* () {
      const signal = options!.signal!;
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      yield { type: "snapshot", ...snap("run_p") };
    })(),
  );
  fake.runs.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(snap("run_p"));
  const hook = renderHook(() => useRunWatch("run_p"));
  await act(() => vi.advanceTimersByTimeAsync(STREAM_WAIT_MS));
  expect(hook.result.current).toEqual({ state: null, interrupted: true, syncedAt: null, unavailable: false });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(hook.result.current).toEqual({ state: snap("run_p"), interrupted: false, syncedAt: Date.now(), unavailable: false });
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
});

test("a poll that never answers is given up on, so the page says it is reconnecting", async () => {
  vi.useFakeTimers();
  fake.runs.stream.mockImplementation(async (_, options) =>
    (async function* () {
      const signal = options!.signal!;
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      yield { type: "snapshot", ...snap("run_h") };
    })(),
  );
  // Held by the same proxy: it answers nothing until it is given up on.
  fake.runs.get.mockImplementationOnce(
    (_, options) => new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
  );
  fake.runs.get.mockResolvedValue(snap("run_h"));
  const hook = renderHook(() => useRunWatch("run_h"));
  await act(() => vi.advanceTimersByTimeAsync(STREAM_WAIT_MS));
  expect(hook.result.current.interrupted).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));
  expect(hook.result.current).toEqual({ state: null, interrupted: true, syncedAt: null, unavailable: false });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(hook.result.current.state).toEqual(snap("run_h"));
  expect(hook.result.current.interrupted).toBe(false);
});

test("a failed final read keeps the last state and retries until reconciled", async () => {
  vi.useFakeTimers();
  const over = snap("run_x");
  over.run.status = "succeeded";
  fake.runs.stream.mockImplementation(async () =>
    (async function* () {
      yield { type: "snapshot", ...over };
    })(),
  );
  const final = { ...over, run: { ...over.run, finishedAt: at } };
  fake.runs.get.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(final);
  const sent = Date.now();
  const hook = renderHook(() => useRunWatch("run_x"));
  await act(async () => {});
  expect(hook.result.current).toEqual({ state: over, interrupted: true, syncedAt: sent, unavailable: false });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(hook.result.current).toEqual({ state: final, interrupted: false, syncedAt: sent + POLL_MS, unavailable: false });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 2));
  expect(fake.runs.get).toHaveBeenCalledTimes(2);
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
});

test("while nothing comes through, the run keeps the time it last came from the server", async () => {
  vi.useFakeTimers();
  openStreams();
  fake.runs.stream.mockImplementationOnce(async () =>
    (async function* () {
      yield { type: "snapshot", ...snap("run_a") };
    })(),
  );
  const sent = Date.now();
  const hook = renderHook(() => useRunWatch("run_a"));
  await act(async () => {});
  expect(hook.result.current).toMatchObject({ interrupted: true, syncedAt: sent });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(hook.result.current).toMatchObject({ interrupted: true, syncedAt: sent });
  // Reconnected: the snapshot that comes is the run as it is now.
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(hook.result.current).toMatchObject({ interrupted: false, syncedAt: sent + 1000 });
});

test("a run refused to its reader on the stream drops what was shown and is no longer asked for", async () => {
  vi.useFakeTimers();
  fake.runs.stream.mockImplementation(async () =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap("run_r") };
      // Access revoked while the stream was open: the next read refuses it.
      throw new ORPCError("NOT_FOUND", { message: "This run doesn't exist." });
    })(),
  );
  const a = renderHook(() => useRunWatch("run_r"));
  const b = renderHook(() => useRunWatch("run_r", { background: true }));
  await act(async () => {});
  expect(a.result.current).toEqual({ state: null, interrupted: false, syncedAt: null, unavailable: true });
  expect(b.result.current).toBe(a.result.current);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
  expect(fake.runs.get).not.toHaveBeenCalled();
});

test("a polled run refused to its reader drops what was shown and is no longer polled", async () => {
  vi.useFakeTimers();
  // Held back on the way: the run is polled.
  fake.runs.stream.mockImplementation(async (_, options) =>
    (async function* () {
      const signal = options!.signal!;
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      yield { type: "snapshot", ...snap("run_r") };
    })(),
  );
  fake.runs.get.mockResolvedValueOnce(snap("run_r")).mockRejectedValue(new ORPCError("NOT_FOUND"));
  const hook = renderHook(() => useRunWatch("run_r"));
  await act(() => vi.advanceTimersByTimeAsync(STREAM_WAIT_MS));
  expect(hook.result.current.state?.run.id).toBe("run_r");
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(hook.result.current).toEqual({ state: null, interrupted: false, syncedAt: null, unavailable: true });
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 3));
  expect(fake.runs.get).toHaveBeenCalledTimes(2);
});

test("references never take the last stream: the conversation they sit in still gets one", async () => {
  openStreams();
  const ids = Array.from({ length: MAX_RUN_STREAMS }, (_, i) => `run_${i}`);
  const references = ids.map((id) => renderHook(() => useRunWatch(id, { background: true })));
  await waitFor(() => references.forEach((r, i) => expect(r.result.current.state?.run.id).toBe(ids[i])));
  expect(fake.runs.stream).toHaveBeenCalledTimes(MAX_RUN_STREAMS - 1);
  expect(fake.runs.get).toHaveBeenCalledTimes(1);
  const chat = renderHook(() => useRunWatch("run_chat"));
  await waitFor(() => expect(chat.result.current.state?.run.id).toBe("run_chat"));
  expect(fake.runs.stream).toHaveBeenLastCalledWith({ runId: "run_chat" }, expect.anything());
});

test("a polled reference streams once its run is also shown in the foreground, sharing one watch", async () => {
  vi.useFakeTimers();
  openStreams();
  const ids = Array.from({ length: MAX_RUN_STREAMS }, (_, i) => `run_${i}`);
  ids.forEach((id) => renderHook(() => useRunWatch(id, { background: true })));
  await act(async () => {});
  const last = ids.at(-1)!;
  expect(fake.runs.stream).not.toHaveBeenCalledWith({ runId: last }, expect.anything());
  const page = renderHook(() => useRunWatch(last));
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  expect(fake.runs.stream).toHaveBeenLastCalledWith({ runId: last }, expect.anything());
  expect(page.result.current.state?.run.id).toBe(last);
});

test("a refusal learned by a refresh or a consent read ends the watch too", async () => {
  openStreams();
  const hook = renderHook(() => useRunWatch("run_a"));
  await waitFor(() => expect(hook.result.current.state?.run.id).toBe("run_a"));
  fake.runs.get.mockRejectedValue(new ORPCError("NOT_FOUND"));
  await expect(refreshRun("run_a")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(hook.result.current).toEqual({ state: null, interrupted: false, syncedAt: null, unavailable: true });
  expect((fake.runs.stream.mock.calls[0]![1]!.signal as AbortSignal).aborted).toBe(true);

  const q = question({ runId: "run_c", stepRunId: "s1", status: "answered", consent: "awaiting" });
  fake.runs.stream.mockImplementation(async (_input, options) =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap("run_c") };
      yield { type: "question" as const, question: q };
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
    })(),
  );
  const consent = renderHook(() => useRunWatch("run_c"));
  await waitFor(() => expect(consent.result.current.unavailable).toBe(true));
  expect(consent.result.current.state).toBeNull();
});

test("a run left to references alone gives the last stream back for the next conversation", async () => {
  openStreams();
  const ids = Array.from({ length: MAX_RUN_STREAMS - 1 }, (_, i) => `run_${i}`);
  ids.forEach((id) => renderHook(() => useRunWatch(id, { background: true })));
  // A run page and a reference to the same run: it takes the last stream.
  const page = renderHook(() => useRunWatch("run_x"));
  const reference = renderHook(() => useRunWatch("run_x", { background: true }));
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(MAX_RUN_STREAMS));
  await waitFor(() => expect(reference.result.current.state?.run.id).toBe("run_x"));
  const stream = fake.runs.stream.mock.calls.at(-1)![1]!.signal as AbortSignal;
  page.unmount();
  await waitFor(() => expect(stream.aborted).toBe(true));
  // Polled at once, with nothing shown as interrupted.
  await waitFor(() => expect(fake.runs.get).toHaveBeenCalledWith({ runId: "run_x" }, expect.anything()));
  expect(reference.result.current.interrupted).toBe(false);
  const chat = renderHook(() => useRunWatch("run_chat"));
  await waitFor(() => expect(chat.result.current.state?.run.id).toBe("run_chat"));
  expect(fake.runs.stream).toHaveBeenLastCalledWith({ runId: "run_chat" }, expect.anything());
});

test("an event already on its way when the run is refused shows nothing of it again", async () => {
  const q = question({ runId: "run_c", stepRunId: "s1", status: "answered", consent: "awaiting" });
  let next!: () => void;
  let refuseRead!: () => void;
  fake.runs.get.mockImplementation(
    () =>
      new Promise((_, reject) => {
        refuseRead = () => reject(new ORPCError("NOT_FOUND"));
      }),
  );
  fake.runs.stream.mockImplementation(async () =>
    (async function* () {
      yield { type: "snapshot" as const, ...snap("run_c") };
      yield { type: "question" as const, question: q };
      await new Promise<void>((resolve) => {
        next = resolve;
      });
      yield { type: "run" as const, run: { ...snap("run_c").run, version: 2 } };
    })(),
  );
  const hook = renderHook(() => useRunWatch("run_c"));
  await waitFor(() => expect(hook.result.current.state?.questions).toHaveLength(1));
  await act(async () => refuseRead());
  expect(hook.result.current.unavailable).toBe(true);
  await act(async () => next());
  expect(hook.result.current).toEqual({ state: null, interrupted: false, syncedAt: null, unavailable: true });
});
