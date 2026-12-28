// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { BrowserLive, RunBrowser, browsedIn, browserStep, usesBrowser, watching } = await import("./BrowserLive.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

type Event = Awaited<ReturnType<typeof fake.runs.browser>> extends AsyncIterable<infer E> ? E : never;

/** `runs.browser` answering these events, then staying open until the view closes it. */
function streams(...events: Event[]) {
  fake.runs.browser.mockImplementation(async (_input, options) =>
    (async function* () {
      yield* events;
      await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve));
    })(),
  );
}

test("closed at first, the view opens on the agent's browser: its frame with its origin, as an image a screen reader names", async () => {
  streams({ type: "frame", jpeg: "/9j/", origin: "http://localhost:3000" });
  render(<BrowserLive target={{ runId: "run_1" }} />);
  expect(fake.runs.browser).not.toHaveBeenCalled();
  const watch = screen.getByRole("button", { name: "Watch the browser" });
  expect(watch.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(watch);
  const image = await screen.findByRole("img", { name: "What the agent’s browser shows, on http://localhost:3000" });
  expect(image.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/");
  screen.getByText("Live");
  expect(fake.runs.browser).toHaveBeenCalledWith({ runId: "run_1" }, expect.anything());
  // Hidden, its connection closes.
  await userEvent.click(screen.getByRole("button", { name: "Hide the browser" }));
  expect(screen.queryByRole("img")).toBeNull();
  expect((fake.runs.browser.mock.calls[0]![1] as { signal: AbortSignal }).signal.aborted).toBe(true);
});

test("no page open, no session running, no live view here, or the run refused: each says so", async () => {
  for (const [event, text] of [
    [{ type: "frame", jpeg: null, origin: null }, "The agent has no page open in its browser."],
    [{ type: "idle" }, "The browser shows here while the agent works."],
    [{ type: "unavailable" }, "Live view isn’t available right now."],
  ] as const) {
    streams(event);
    // A run of its own each: a view left open stays open in its turn.
    render(<BrowserLive target={{ runId: `run_${event.type}_${text.length}` }} />);
    await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
    expect((await screen.findByRole("status")).textContent).toBe(text);
    cleanup();
  }
  fake.runs.browser.mockRejectedValue(new ORPCError("NOT_FOUND"));
  render(<BrowserLive target={{ runId: "run_refused" }} />);
  await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
  expect((await screen.findByRole("status")).textContent).toBe("You can no longer see this conversation.");
});

test("only a Browser action, as either CLI names it, offers the view", () => {
  const trace = (text: string) => ({ id: text, kind: "trace" as const, text });
  expect(usesBrowser([trace("mcp__browser__browser_navigate")])).toBe(true);
  expect(usesBrowser([trace("browser_click")])).toBe(true);
  expect(usesBrowser([trace("Browser browser_navigate")])).toBe(true);
  expect(usesBrowser([trace("Bash"), trace("mcp__job__files_read"), { id: "t", kind: "text", text: "browser_navigate" }])).toBe(false);
  // A Job's stored rows: a tool row's text is its name.
  const rows = [
    { role: "tool", text: "mcp__web__browser_navigate", stepRunId: "s1" },
    { role: "tool", text: "Read", stepRunId: "s2" },
  ];
  expect(browserStep(rows)?.stepRunId).toBe("s1");
  expect(browserStep([{ role: "assistant", text: "browser_navigate" }, rows[1]!])).toBeUndefined();
});

test("the chat's step goes with the run, and a dropped connection shows no frame as live", async () => {
  let end: () => void = () => undefined;
  fake.runs.browser.mockImplementationOnce(async () =>
    (async function* () {
      yield { type: "frame" as const, jpeg: "/9j/", origin: null };
      await new Promise<void>((resolve) => (end = resolve));
    })(),
  );
  streams();
  render(<BrowserLive target={{ runId: "run_1", stepRunId: "step_1" }} />);
  await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
  await screen.findByRole("img", { name: "What the agent’s browser shows" });
  expect(fake.runs.browser).toHaveBeenCalledWith({ runId: "run_1", stepRunId: "step_1" }, expect.anything());
  end();
  expect((await screen.findByRole("status")).textContent).toBe("Connecting to the agent’s browser…");
  expect(screen.queryByText("Live")).toBeNull();
});

test("a view opened in a turn stays open past a card, even with no work part live meanwhile; the next turn starts closed", async () => {
  streams({ type: "frame", jpeg: "/9j/", origin: null });
  const turn = { runId: "run_9", stepRunId: "step_9", turn: "msg_1" };
  const { unmount } = render(<BrowserLive target={turn} />);
  await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
  await screen.findByRole("img");
  // The card arrives alone: the work part ends, and none is live until the agent's next row.
  unmount();
  expect(watching(turn)).toBe(true);
  // The work part after the card, with no Browser action yet, opens on it.
  render(<BrowserLive target={turn} />);
  await screen.findByRole("img");
  cleanup();
  // The owner's next message: a new turn, closed.
  const next = { ...turn, turn: "msg_2" };
  expect(watching(next)).toBe(false);
  render(<BrowserLive target={next} />);
  expect(screen.getByRole("button", { name: "Watch the browser" }).getAttribute("aria-expanded")).toBe("false");
  // Hidden by hand, it stays hidden past the next card, and its button stays to watch again.
  await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
  await userEvent.click(screen.getByRole("button", { name: "Hide the browser" }));
  expect(watching(next)).toBe(false);
  expect(browsedIn(next)).toBe(true);
});

test("with two steps, a Job's page watches the live step that last used Browser, never an ended one", async () => {
  streams();
  const rows = [
    { role: "tool", text: "mcp__web__browser_navigate", stepRunId: "s1" },
    { role: "tool", text: "Read", stepRunId: "s2" },
  ];
  // The step that browsed has ended: nothing to watch.
  const { rerender } = render(
    <RunBrowser
      runId="run_job"
      messages={rows}
      steps={[
        { id: "s1", status: "succeeded" },
        { id: "s2", status: "running" },
      ]}
    />,
  );
  expect(screen.queryByRole("button")).toBeNull();
  // An earlier step browsed, the live one too: the live one's.
  rerender(
    <RunBrowser
      runId="run_job"
      messages={[
        ...rows,
        { role: "tool", text: "mcp__web__browser_click", stepRunId: "s2" },
        { role: "tool", text: "mcp__web__browser_click", stepRunId: "s1" },
      ]}
      steps={[
        { id: "s1", status: "failed" },
        { id: "s2", status: "waiting" },
      ]}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
  expect(fake.runs.browser).toHaveBeenCalledWith({ runId: "run_job", stepRunId: "s2" }, expect.anything());
  // Another step browses next: the view stays open on its browser, and hidden there, it is hidden for the run.
  rerender(
    <RunBrowser
      runId="run_job"
      messages={[...rows, { role: "tool", text: "mcp__web__browser_click", stepRunId: "s3" }]}
      steps={[
        { id: "s2", status: "running" },
        { id: "s3", status: "running" },
      ]}
    />,
  );
  await waitFor(() => expect(fake.runs.browser).toHaveBeenLastCalledWith({ runId: "run_job", stepRunId: "s3" }, expect.anything()));
  await userEvent.click(screen.getByRole("button", { name: "Hide the browser" }));
  expect(watching({ runId: "run_job" })).toBe(false);
});
