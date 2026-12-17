// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { CALLS_A_MINUTE } from "../lib/page-calls.ts";

type Options = {
  csp: { cdnOrigins?: string[] };
  onOpenLink: (url: string) => void;
  onError: (e: { kind: string }) => void;
  onCallTool: (call: { name: string; arguments?: object }) => Promise<unknown>;
};
const frame = vi.hoisted(() => ({ options: undefined as unknown, written: [] as string[] }));
vi.mock("generative-frame/react", () => {
  const widget = { ended: false, write: (code: string) => frame.written.push(code), end: () => Promise.resolve({ blank: false }) };
  return {
    useThemeTokens: () => ({}),
    useWidget: (options: unknown) => {
      frame.options = options;
      return { ref: () => {}, widget };
    },
  };
});
const { ArtifactFrame } = await import("./ArtifactFrame.tsx");
const options = () => frame.options as Options;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  frame.written = [];
});

test("an approved page runs only its own scripts, and what its policy blocks in its data is no failure", () => {
  const failed = vi.fn();
  render(<ArtifactFrame code="<script>go()</script>" onFailed={failed} approved />);
  expect(frame.written.join("")).toMatch(/<script nonce="[^"]+">go\(\)<\/script>/);
  options().onError({ kind: "csp" });
  options().onError({ kind: "resource" });
  expect(failed).not.toHaveBeenCalled();
  options().onError({ kind: "script" });
  expect(failed).toHaveBeenCalledTimes(1);
});

test("only a page in use is given the workspace's data: any other frame gets its own examples, approved policy or not", async () => {
  const code = '<p>Hi</p><script type="application/json" id="examples">{"tables_list":{"all":["example"]}}</script>';
  for (const approved of [false, true]) {
    render(<ArtifactFrame code={code} onFailed={() => {}} approved={approved} />);
    expect(await options().onCallTool({ name: "tables_list" })).toEqual(["example"]);
    cleanup();
  }
  const ask = vi.fn(async () => ["live"]);
  render(<ArtifactFrame code={code} onFailed={() => {}} approved onCall={ask} />);
  expect(await options().onCallTool({ name: "tables_list" })).toEqual(["live"]);
  for (let n = 1; n < CALLS_A_MINUTE; n++) await options().onCallTool({ name: "tables_list" });
  await act(() => expect(options().onCallTool({ name: "tables_list" })).rejects.toThrow(/asking for too much/));
  expect(screen.getByRole("status").textContent).toMatch(/asking for too much/);
  expect(ask).toHaveBeenCalledTimes(CALLS_A_MINUTE);
});

test("a link opens only once the person agrees to the address they read, and only over https", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const user = userEvent.setup();
  render(<ArtifactFrame code="<p>Hi</p>" onFailed={() => {}} />);
  expect(frame.written).toEqual(["<p>Hi</p>"]);
  act(() => options().onOpenLink("http://example.com/plain"));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => options().onOpenLink("https://example.com/first"));
  act(() => options().onOpenLink("https://example.com/second"));
  expect(screen.getByText("https://example.com/first")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open" }));
  expect(opened).toHaveBeenCalledWith("https://example.com/first", "_blank", "noopener,noreferrer");
  act(() => options().onOpenLink("https://example.com/third"));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(opened).toHaveBeenCalledTimes(1);
});
