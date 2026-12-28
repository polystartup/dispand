// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import "../test/jsdom-shims.ts";
import { createI18n } from "../lib/i18n.ts";

let search: Record<string, string> = {};
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, fullPath: "/settings/agents/new", useSearch: () => search }),
  useNavigate: () => navigate,
}));
// Each start's form is its own test's: here, which one the page shows.
vi.mock("../components/settings/AgentEditor.tsx", () => ({
  AgentEditor: ({ defaultHarnessId }: { defaultHarnessId?: string }) => <p>editor {defaultHarnessId}</p>,
}));
vi.mock("../components/agents/NewAgentStart.tsx", () => ({
  STARTS: ["scratch", "template", "existing"],
  StartChoice: ({ onChange }: { onChange: (start: string) => void }) => (
    <button type="button" onClick={() => onChange("template")}>
      From a template
    </button>
  ),
  TemplateStart: ({ harnessId }: { harnessId?: string }) => <p>templates {harnessId}</p>,
  ExistingStart: ({ from }: { from?: string }) => <p>copy of {from}</p>,
}));
const { Route } = await import("./_app.settings.agents.new.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const open = () => {
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <Page />
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("New agent starts from scratch, and the start picked is kept in the address", async () => {
  search = { harness: "h1" };
  const user = open();
  expect(screen.getByText("editor h1")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "From a template" }));
  const [{ search: next, replace }] = navigate.mock.calls[0] as [{ search: (prev: object) => object; replace: boolean }];
  expect([next({ harness: "h1" }), replace]).toEqual([{ harness: "h1", start: "template" }, true]);
});

test("each start shows its own form: a template's with the harness, a copy's with the agent it copies", () => {
  search = { start: "template", harness: "h1" };
  open();
  expect(screen.getByText("templates h1")).toBeTruthy();
  cleanup();
  search = { start: "existing", from: "agent_1" };
  open();
  expect(screen.getByText("copy of agent_1")).toBeTruthy();
  expect(screen.queryByText(/editor/)).toBeNull();
});
