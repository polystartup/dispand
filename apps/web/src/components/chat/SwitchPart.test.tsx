// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { ComponentProps } from "react";
import type { SwitchRef } from "@dispand/domain/messages/record-result.ts";
import { SwitchPart } from "./SwitchPart.tsx";

afterEach(cleanup);

const line = (result: SwitchRef) => {
  render(<SwitchPart {...({ result } as ComponentProps<typeof SwitchPart>)} />);
  return screen.getByRole("status").textContent;
};

test("a switch on one CLI names its models; one between CLIs names each CLI too; a CLI's own default names the CLI; screen readers are told", () => {
  expect(line({ kind: "switch", from: { harness: "Claude Code", model: "opus" }, to: { harness: "Claude Code", model: "sonnet" } })).toBe(
    "Switched from opus to sonnet",
  );
  cleanup();
  expect(line({ kind: "switch", from: { harness: "Claude Code", model: "sonnet" }, to: { harness: "Codex", model: "gpt-5.2" } })).toBe(
    "Switched from Claude Code · sonnet to Codex · gpt-5.2",
  );
  cleanup();
  expect(line({ kind: "switch", from: { harness: "Claude Code", model: "opus" }, to: { harness: "Codex", model: null } })).toBe(
    "Switched from Claude Code · opus to Codex",
  );
  cleanup();
  // Two harnesses of one name and model (on two runners): each still named.
  expect(line({ kind: "switch", from: { harness: "Codex", model: "gpt-5.2" }, to: { harness: "Codex", model: "gpt-5.2" } })).toBe(
    "Switched from Codex · gpt-5.2 to Codex · gpt-5.2",
  );
});
