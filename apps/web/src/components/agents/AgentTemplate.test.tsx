// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import "../../test/jsdom-shims.ts";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, search }: { children: ReactNode; to: string; search: Record<string, string> }) => (
    <a href={`${to}?${new URLSearchParams(search).toString()}`}>{children}</a>
  ),
}));
const { TemplateWell } = await import("./AgentTemplate.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const agent = { id: "agent_1", name: "Intake FR", template: "Intake", plugin: { name: "law-firm" } };

const show = (unsaved = false, onUnlinked = vi.fn()) => {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TemplateWell agent={agent} unsaved={unsaved} onUnlinked={onUnlinked} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
  return userEvent.setup();
};

test("it says which template the agent follows, and Duplicate opens New agent on a copy of it", () => {
  show();
  const well = screen.getByRole("region", { name: "Template" });
  expect(well.textContent).toContain("Made from the template law-firm/Intake. law-firm keeps its instructions, skills and what it asks for up to date.");
  expect(within(well).getByRole("link", { name: "Duplicate" }).getAttribute("href")).toBe("/settings/agents/new?start=existing&from=agent_1");
});

test("unlinking asks first, Keep it linked does nothing, and once confirmed the page hears of it", async () => {
  fake.agents.unlink.mockResolvedValue(undefined as never);
  const onUnlinked = vi.fn();
  const user = show(false, onUnlinked);
  await user.click(screen.getByRole("button", { name: "Unlink from law-firm" }));
  const dialog = await screen.findByRole("dialog", { name: "Unlink Intake FR from law-firm?" });
  await user.click(within(dialog).getByRole("button", { name: "Keep it linked" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(fake.agents.unlink).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Unlink from law-firm" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Unlink from law-firm" }));
  await waitFor(() => expect(onUnlinked).toHaveBeenCalledWith("law-firm"));
  expect(fake.agents.unlink.mock.calls[0]?.[0]).toEqual({ id: "agent_1" });
});

test("it waits while the form holds unsaved changes", () => {
  show(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Unlink from law-firm" }).disabled).toBe(true);
});
