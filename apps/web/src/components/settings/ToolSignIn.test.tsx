// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { ToolSignIn } from "./ToolSignIn.tsx";

afterEach(cleanup);

test("ToolSignIn says where the sign-in stands and offers Connect or Re-authorize", () => {
  const { rerender } = render(<ToolSignIn status="authorize" clientId={null} onConnect={() => {}} />);
  expect(screen.getByRole("status").textContent).toMatch(/Not connected yet/);
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  rerender(<ToolSignIn status="connected" clientId={null} onConnect={() => {}} />);
  expect(screen.getByRole("status").textContent).toBe("Connected.");
  expect(screen.getByRole("button", { name: "Re-authorize" })).toBeTruthy();
  rerender(<ToolSignIn status="reauthorize" clientId={null} onConnect={() => {}} />);
  expect(screen.getByRole("status").textContent).toMatch(/stopped working/);
  expect(screen.getByRole("button", { name: "Re-authorize" })).toBeTruthy();
});

test("ToolSignIn connects without a client unless one is entered", async () => {
  const connect = vi.fn();
  render(<ToolSignIn status="authorize" clientId={null} onConnect={connect} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenLastCalledWith();
  await user.click(screen.getByRole("button", { name: "Enter a client id" }));
  await user.type(screen.getByLabelText("Client id"), "given-id");
  await user.type(screen.getByLabelText("Client secret"), "given-secret");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenLastCalledWith({ clientId: "given-id", clientSecret: "given-secret" });
});

test("ToolSignIn keeps a stored client unless it is changed or cleared, and never shows its secret", async () => {
  const connect = vi.fn();
  render(<ToolSignIn status="connected" clientId="given-id" onConnect={connect} />);
  expect(screen.getByLabelText<HTMLInputElement>("Client id").value).toBe("given-id");
  expect(screen.getByLabelText<HTMLInputElement>("Client secret").value).toBe("");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Re-authorize" }));
  expect(connect).toHaveBeenLastCalledWith();
  await user.clear(screen.getByLabelText("Client id"));
  await user.click(screen.getByRole("button", { name: "Re-authorize" }));
  expect(connect).toHaveBeenLastCalledWith(null);
});

test("ToolSignIn shows the client fields when asked for a client id", () => {
  render(<ToolSignIn status="authorize" clientId={null} askClient onConnect={() => {}} />);
  expect(screen.getByLabelText("Client id")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enter a client id" })).toBeNull();
});

test("ToolSignIn says when the install provides a client, connects with it, and still lets the owner enter their own", async () => {
  const connect = vi.fn();
  render(<ToolSignIn status="authorize" clientId={null} providedClient onConnect={connect} />);
  expect(screen.getByText(/Uses the Google client this install provides/)).toBeTruthy();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenLastCalledWith();
  await user.click(screen.getByRole("button", { name: "Enter a client id" }));
  expect(screen.queryByText(/Uses the Google client this install provides/)).toBeNull();
  await user.type(screen.getByLabelText("Client id"), "own-id");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(connect).toHaveBeenLastCalledWith({ clientId: "own-id" });
});

test("ToolSignIn's hint for Microsoft's provided client says a work account may need its administrator's approval", () => {
  render(<ToolSignIn status="authorize" clientId={null} providedClient catalogId="microsoft-mail" onConnect={vi.fn()} />);
  expect(screen.getByText(/Uses the Microsoft client this install provides.*administrator may have to approve Dispand/)).toBeTruthy();
  expect(screen.queryByText(/Google/)).toBeNull();
});

test("ToolSignIn says who signed the tool in and when, or only when once they left", () => {
  const at = new Date("2026-12-03T10:12:00Z");
  const { rerender } = render(<ToolSignIn status="connected" clientId={null} signedIn={{ at, by: "Ada" }} onConnect={() => {}} />);
  expect(screen.getByText(/^Signed in by Ada, .*2026/)).toBeTruthy();
  rerender(<ToolSignIn status="connected" clientId={null} signedIn={{ at, by: null }} onConnect={() => {}} />);
  expect(screen.getByText(/^Signed in on .*2026/)).toBeTruthy();
});
