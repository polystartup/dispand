// @vitest-environment jsdom
import "../test/jsdom-shims.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../lib/query-client.ts";

vi.mock("../lib/api.ts", async () => (await import("../test/fake-api.ts")).apiModule());
const { fake } = await import("../test/fake-api.ts");
let search: { page?: string } = {};
let hash = "";
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => search, fullPath: "/help" }),
  useNavigate: () => navigate,
  useRouter: () => null,
  useRouterState: () => hash,
  Link: ({ search: to, children, className }: { search: Record<string, string>; children: ReactNode; className?: string }) => (
    <a href={`/help?${new URLSearchParams(to).toString()}`} className={className}>
      {children}
    </a>
  ),
}));
const newAssistantConversation = vi.fn();
vi.mock("../lib/chat-sessions-context.ts", () => ({ NEW_CONVERSATION: "new", useChatSessions: () => ({ newAssistantConversation }) }));
const { Route } = await import("./_app.help.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  hash = "";
});

const stem = { path: "agents/stem", group: "Agents and chats", title: "Stem", description: "The built-in agent." };
const harnesses = { path: "agents/harnesses", group: "Agents and chats", title: "Harnesses", description: "Where agents run." };
const start = { path: "index", group: "", title: "Dispand documentation", description: "Start here." };

function open(at: typeof search) {
  search = at;
  const Page = Route.options.component as () => React.JSX.Element;
  render(
    <QueryClientProvider client={createQueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

test("lists the guide's pages by group, each a link to it, and Ask Stem starts a conversation with Stem", async () => {
  fake.help.pages.mockResolvedValue([start, stem, harnesses]);
  const user = open({});
  const group = (await screen.findByRole("heading", { name: "Agents and chats" })).closest("section")!;
  expect(
    within(group)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href")),
  ).toEqual(["/help?page=agents%2Fstem", "/help?page=agents%2Fharnesses"]);
  expect(screen.getByRole("link", { name: /Dispand documentation/ })).toBeTruthy();
  expect(fake.help.pages).toHaveBeenCalledWith({}, expect.anything());
  await user.click(screen.getByRole("button", { name: "Ask Stem" }));
  expect(newAssistantConversation).toHaveBeenCalledWith(undefined, "");
  expect(navigate).toHaveBeenCalledWith({ to: "/assistant", search: { run: "new" } });
});

test("a search says how many pages hold it, keeps the words out of the address, and offers Stem when none does", async () => {
  fake.help.pages.mockResolvedValue([harnesses]);
  const user = open({});
  await user.type(screen.getByLabelText("Search the guide"), "harness");
  await vi.waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 page"));
  expect(fake.help.pages).toHaveBeenCalledWith({ query: "harness" }, expect.anything());
  expect(screen.getByRole("link", { name: /Harnesses/ }).getAttribute("href")).toBe("/help?page=agents%2Fharnesses");
  expect(navigate).not.toHaveBeenCalled();
  fake.help.pages.mockResolvedValue([]);
  await user.clear(screen.getByLabelText("Search the guide"));
  await user.type(screen.getByLabelText("Search the guide"), "zebra");
  expect(await screen.findByText('No page of the guide mentions "zebra"')).toBeTruthy();
  await user.click(screen.getAllByRole("button", { name: "Ask Stem" }).at(-1)!);
  expect(newAssistantConversation).toHaveBeenCalledWith(undefined, "zebra");
});

test("shows a page with its title focused, and says so when the version's guide has no such page", async () => {
  fake.help.page.mockResolvedValue({ ...stem, text: "Stem answers.\n\nSee [Harnesses](/help?page=agents/harnesses)." });
  const user = open({ page: "agents/stem" });
  const title = await screen.findByRole("heading", { level: 1, name: "Stem" });
  await vi.waitFor(() => expect(document.activeElement).toBe(title));
  expect(screen.getByText("Stem answers.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Harnesses" }).title).toBe("/help?page=agents/harnesses");
  await user.click(screen.getByRole("button", { name: "Ask Stem" }));
  expect(newAssistantConversation).toHaveBeenCalledWith(undefined, 'About the guide\'s page "Stem": ');
  cleanup();
  const { ORPCError } = await import("@orpc/client");
  fake.help.page.mockRejectedValue(new ORPCError("NOT_FOUND", { message: "This page is not in the guide of this version." }));
  open({ page: "gone" });
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "This page is not in the guide of this version.");
});

test("a link to a section opens the page at that section: each heading has the docs site's id", async () => {
  fake.help.page.mockResolvedValue({ ...stem, text: "Intro.\n\n## Who receives what?\n\nEveryone.\n\n### Plans & limits\n\nSome." });
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = scrolled;
  hash = "who-receives-what";
  open({ page: "agents/stem" });
  const section = await screen.findByRole("heading", { level: 2, name: "Who receives what?" });
  await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
  expect(section.id).toBe("who-receives-what");
  expect(scrolled.mock.contexts[0]).toBe(section);
  expect(screen.getByRole("heading", { level: 3, name: "Plans & limits" }).id).toBe("plans--limits");
});
