// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAui } from "@assistant-ui/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RunSnapshot } from "../../lib/run-state.ts";
import "../../test/jsdom-shims.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { attachment, workflowView } = await import("../../test/fixtures.ts");

const { ChatPanel } = await import("./ChatPanel.tsx");
// Loaded up front, or the first chat's wait would include transforming the whole chat stack.
await import("./ChatSessionHost.tsx");
const { ChatSessionsProvider, useChatSessions } = await import("../../lib/chat-sessions.tsx");

test("inactive conversations release watchers and reactivate with their draft", async () => {
  const { show, user } = mountSession();
  await user.type(await screen.findByLabelText("Message"), "Retained draft");
  const firstSignal = fake.runs.stream.mock.calls[0]![1]!.signal as AbortSignal;
  show([{ surfaceKey: "left", runId: "run_2" }]);
  await waitFor(() => expect(firstSignal.aborted).toBe(true));
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(2));
  const secondSignal = fake.runs.stream.mock.calls[1]![1]!.signal as AbortSignal;
  show([{ surfaceKey: "left", runId: "run_1" }]);
  await waitFor(() => expect(secondSignal.aborted).toBe(true));
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(3));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe("Retained draft");
  show([]);
  await waitFor(() => expect((fake.runs.stream.mock.calls[2]![1]!.signal as AbortSignal).aborted).toBe(true));
});

test("a break in live updates keeps the transcript and focused draft until fresh data arrives", async () => {
  const run = snapshot("run_1");
  run.messages = [{ id: "msg_1", runId: "run_1", stepRunId: "run_1_chat", role: "user", text: "Check this case", createdAt: at }];
  const disconnect = deferred<void>();
  const nextSnapshot = deferred<void>();
  fake.runs.stream
    .mockImplementationOnce(async () =>
      (async function* () {
        yield { type: "snapshot", ...run };
        await disconnect.promise;
      })(),
    )
    .mockImplementationOnce(async (_input: unknown, { signal }: { signal?: AbortSignal } = {}) =>
      (async function* () {
        await nextSnapshot.promise;
        yield { type: "snapshot", ...run };
        await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
      })(),
    );
  const { user } = mountSession();
  await screen.findByText("Check this case");
  await user.type(box(), "Follow-up draft");
  await act(async () => disconnect.resolve());
  const notice = await screen.findByText("Reconnecting to live updates…");
  expect(notice.getAttribute("role")).toBe("status");
  expect(screen.getByText("Check this case")).toBeTruthy();
  expect(box().value).toBe("Follow-up draft");
  expect(document.activeElement).toBe(box());

  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(2));
  expect(notice.isConnected).toBe(true);
  await act(async () => nextSnapshot.resolve());
  await waitFor(() => expect(notice.textContent).toBe(""));
  expect(notice.isConnected).toBe(true);
  expect(screen.getByText("Check this case")).toBeTruthy();
  expect(box().value).toBe("Follow-up draft");
  expect(document.activeElement).toBe(box());
});

test("a conversation refused to its reader shows nothing of it and takes no more messages", async () => {
  const run = snapshot("run_1");
  run.messages = [{ id: "msg_1", runId: "run_1", stepRunId: "run_1_chat", role: "user", text: "Check this case", createdAt: at }];
  const revoke = deferred<void>();
  fake.runs.stream.mockImplementationOnce(async () =>
    (async function* () {
      yield { type: "snapshot", ...run };
      await revoke.promise;
      throw new ORPCError("NOT_FOUND");
    })(),
  );
  mountSession();
  await screen.findByText("Check this case");
  await act(async () => revoke.resolve());
  const notice = await screen.findByText("This conversation isn't available any more.");
  expect(notice.getAttribute("role")).toBe("status");
  expect(screen.queryByText("Check this case")).toBeNull();
  expect(box().disabled).toBe(true);
  expect(fake.runs.stream).toHaveBeenCalledTimes(1);
});

test("explicit New disposes unreachable fresh runtimes after an upload settles", async () => {
  const upload = deferred<ReturnType<typeof attachment>>();
  fake.files.hold.mockReturnValue(upload.promise);
  const { user } = mountSession([{ surfaceKey: "left", runId: null }]);
  await user.type(box(), "Discarded draft");
  await user.click(screen.getByRole("button", { name: "Attach a file" }));
  await user.upload(document.body.querySelector<HTMLInputElement>("input[type=file]")!, new File(["bytes"], "pending.txt"));
  await waitFor(() => expect(fake.files.hold).toHaveBeenCalledOnce());
  await user.click(screen.getByRole("button", { name: "Fresh session" }));
  expect(box().value).toBe("");
  expect(screen.getByTestId("host-count").textContent).toBe("2");
  await act(async () => upload.resolve(attachment({ id: "att_old" })));
  await waitFor(() => expect(screen.getByTestId("host-count").textContent).toBe("1"));
  expect(screen.queryByText("pending.txt")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Fresh session" }));
  expect(screen.getByTestId("host-count").textContent).toBe("1");
});

function SessionControls() {
  const sessions = useChatSessions();
  const hosts = useSyncExternalStore(sessions.subscribe, sessions.getHosts, sessions.getHosts);
  return (
    <>
      <span data-testid="host-count">{hosts.length}</span>
      <button onClick={() => sessions.newConversation("left")}>Fresh session</button>
    </>
  );
}

test("another visible widget keeps the shared run watcher until it also leaves", async () => {
  const { show } = mountSession([
    { surfaceKey: "left", runId: "run_1" },
    { surfaceKey: "right", runId: "run_1" },
  ]);
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledOnce());
  const signal = fake.runs.stream.mock.calls[0]![1]!.signal as AbortSignal;
  show([{ surfaceKey: "right", runId: "run_1" }]);
  expect(signal.aborted).toBe(false);
  show([]);
  await waitFor(() => expect(signal.aborted).toBe(true));
});

test("reactivation waits for a current run snapshot before sending a retained draft", async () => {
  const { show, user } = mountSession();
  await user.type(await screen.findByLabelText("Message"), "Retained draft");
  show([]);
  const resumed = deferred<RunSnapshot>();
  fake.runs.stream.mockImplementationOnce(async (_input: unknown, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield { type: "snapshot", ...(await resumed.promise) };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    })(),
  );
  show([{ surfaceKey: "left", runId: "run_1" }]);
  await waitFor(() => expect(fake.runs.stream).toHaveBeenCalledTimes(2));
  expect(box().value).toBe("Retained draft");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  await act(async () => resumed.resolve(snapshot("run_1")));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(false));
});

const at = new Date(0);
function snapshot(runId: string): RunSnapshot {
  return {
    run: {
      id: runId,
      source: "workflow",
      workflowId: "wf_1",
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
    steps: [
      {
        id: `${runId}_chat`,
        runId,
        nodeId: "n_chat",
        iteration: 0,
        status: "running",
        turnStatus: "unknown",
        turnId: null,
        interruptible: false,
        outputs: null,
        error: null,
        startedAt: at,
        finishedAt: null,
        queuedAt: null,
        interactive: true,
        prompt: null,
      },
    ],
    messages: [],
    questions: [],
    queue: [],
  };
}

beforeEach(() => {
  fake.workflows.get.mockResolvedValue(workflowView());
  fake.runs.stream.mockImplementation(async ({ runId }: { runId: string }, { signal }: { signal?: AbortSignal } = {}) =>
    (async function* () {
      yield { type: "snapshot", ...snapshot(runId) };
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
    })(),
  );
  fake.assistantCommands.mockResolvedValue({
    entries: [{ name: "tidy", description: "Tidy tables", source: "dispand", skillId: "skill_tidy" }],
    nativeUnavailable: false,
    skillsOnly: false,
  });
  fake.files.hold.mockResolvedValue(attachment({ id: "att_notes", name: "notes.txt", mime: "application/octet-stream", size: 2, image: false }));
  fake.runs.sendChat.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function QuoteAction() {
  const aui = useAui();
  return (
    <button type="button" onClick={() => aui.composer.setQuote({ text: "Quoted source", messageId: "answer_1" })}>
      Quote source
    </button>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Surface = { surfaceKey: string; runId: string | null };
function mountSession(initial: Surface[] = [{ surfaceKey: "left", runId: "run_1" }]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const started = vi.fn();
  const tree = (surfaces: Surface[], session: string) => (
    <QueryClientProvider client={client}>
      <ChatSessionsProvider key={session}>
        <SessionControls />
        {surfaces.map(({ surfaceKey, runId }) => (
          <section aria-label={surfaceKey} key={surfaceKey}>
            <ChatPanel
              surfaceKey={surfaceKey}
              workflowId="wf_1"
              assistantAgentId="assistant"
              runId={runId}
              onRunStarted={started}
              composerTools={<QuoteAction />}
            />
          </section>
        ))}
      </ChatSessionsProvider>
    </QueryClientProvider>
  );
  const view = render(tree(initial, "session_1"));
  return {
    user: userEvent.setup(),
    started,
    show: (surfaces: Surface[], session = "session_1") => view.rerender(tree(surfaces, session)),
  };
}

const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message");
