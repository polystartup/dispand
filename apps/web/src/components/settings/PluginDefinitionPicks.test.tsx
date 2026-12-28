// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { useDefinitionPicks } from "./PluginDefinitionPicks.tsx";

afterEach(cleanup);

const wrapper = ({ children }: { children: ReactNode }) => <I18nextProvider i18n={createI18n("en")}>{children}</I18nextProvider>;
const intake = { name: "Intake", setUp: false, harness: "cli", tools: [], skills: [], consults: [], systemPrompt: "" };

test("a proposal's setup starts with each agent it names, its own name kept and one without a name as the template's, whatever their case", () => {
  const harnesses = [{ id: "harness_1", name: "Claude Code", type: "cli" }];
  const initial = {
    agents: [
      { name: "intake", harnessId: "harness_1", as: "Intake FR" },
      { name: "Intake", harnessId: "harness_1" },
    ],
  };
  const { result } = renderHook(() => useDefinitionPicks({ primitives: [], agents: [intake], triggers: [] } as never, harnesses as never, false, initial), {
    wrapper,
  });
  expect(result.current.pick.agents).toEqual([
    { name: "Intake", harnessId: "harness_1", as: "Intake FR" },
    // Sent as no name: the template's own, so a setup cut short resumes with the agent it made.
    { name: "Intake", harnessId: "harness_1" },
  ]);
  expect(result.current.blank).toBe(false);
});
