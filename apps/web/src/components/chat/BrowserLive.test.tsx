// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { BrowserLive, browserStep, usesBrowser } = await import("./BrowserLive.tsx");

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
    render(<BrowserLive target={{ runId: "run_1" }} />);
    await userEvent.click(screen.getByRole("button", { name: "Watch the browser" }));
    expect((await screen.findByRole("status")).textContent).toBe(text);
    cleanup();
  }
  fake.runs.browser.mockRejectedValue(new ORPCError("NOT_FOUND"));
  render(<BrowserLive target={{ runId: "run_1" }} />);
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
