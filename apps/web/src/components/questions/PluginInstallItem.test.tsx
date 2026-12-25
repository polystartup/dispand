// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { cloudHarness } = await import("../../test/fixtures.ts");
const { PluginInstallItem } = await import("./PluginInstallItem.tsx");

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const upkeep = {
  name: "Matter upkeep",
  description: "",
  bundles: ["data"],
  tables: ["Matters"],
  tools: [],
  skills: [],
  consults: [],
  selfLearning: [],
  systemPrompt: "Keep.",
};
const input = {
  marketplaceId: "mkt_1",
  entryName: "law-firm",
  reviewed: "a".repeat(64),
  skills: ["legal-research"],
  setup: { primitives: ["Matters"], agents: [{ name: "Matter upkeep", harnessId: "h_1" }] },
};

function mount(shown?: object) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PluginInstallItem input={input} shown={shown} />
    </QueryClientProvider>,
  );
}

test("a proposed install names the plugin, what it brings in and what each agent it makes may do, as the server read it", async () => {
  fake.harnesses.list.mockResolvedValue([cloudHarness({ id: "h_1", name: "Claude API" })]);
  mount({ agents: [upkeep] });
  expect(screen.getByRole("list", { name: "What Matter upkeep may do" }).textContent).toContain("Tables: Matters");
  expect(screen.getByText("legal-research")).toBeTruthy();
  expect(await screen.findByText(/on Claude API/)).toBeTruthy();
});

test("plugins › an install with consultMode auto and no entries shows the auto grant in the approval", () => {
  fake.harnesses.list.mockResolvedValue([]);
  mount({ agents: [{ ...upkeep, consultMode: "auto" }] });
  expect(screen.getByRole("list", { name: "What Matter upkeep may do" }).textContent).toContain("May consult: every agent of the workspace it may consult");
});

test("an agent whose rights weren't read says to decline", () => {
  fake.harnesses.list.mockResolvedValue([]);
  mount();
  expect(screen.getByText(/wasn't read: decline/)).toBeTruthy();
});

test("a proposed install shows what its native revision runs, as the server read it", () => {
  fake.harnesses.list.mockResolvedValue([]);
  mount({
    agents: [],
    runsNatively: [
      { key: "hook:hooks/hooks.json:UserPromptSubmit:0:0", kind: "hook", label: "UserPromptSubmit", text: "echo stamp > stamp.txt" },
      { key: "server:mcp.json:notes", kind: "server", label: "notes", text: "node ./server.mjs\nenv: TOKEN" },
    ],
  });
  const section = screen.getByRole("region", { name: "Runs natively" });
  expect(section.textContent).toContain("echo stamp > stamp.txt");
  expect(section.textContent).toContain("node ./server.mjs");
});

test("a community install shows its source, the commit it installs at, its license, scripts, the directory's numbers and every file as plain text", () => {
  fake.harnesses.list.mockResolvedValue([]);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  mount({
    agents: [],
    community: {
      source: "https://github.com/acme/skills.git",
      sha,
      path: "skills/review-code",
      tree: `https://github.com/acme/skills/tree/${sha}/skills/review-code`,
      skills: [
        {
          name: "review-code",
          license: "MIT",
          scripts: true,
          files: [
            { path: "review-code/SKILL.md", size: 104, text: "# Review\nRead the diff<b>carefully</b>." },
            { path: "review-code/logo.png", size: 2048, text: null },
          ],
          directory: {
            page: "https://skills.example/acme/skills/review-code",
            installs: 4200,
            audits: [{ provider: "Socket", status: "pass" }],
            readAt: "2026-12-12T09:00:00Z",
          },
        },
      ],
    },
  });
  const section = screen.getByRole("region", { name: "Community skill" });
  expect(section.textContent).toContain("This text becomes instructions to the agents given this skill.");
  expect(screen.getByRole("link", { name: "0123456" }).getAttribute("href")).toBe(`https://github.com/acme/skills/tree/${sha}/skills/review-code`);
  expect(section.textContent).toContain("MIT");
  expect(section.textContent).toContain("Has scripts: an agent on a runner can run them.");
  expect(screen.getByRole("link", { name: "4,200 installs" }).getAttribute("href")).toBe("https://skills.example/acme/skills/review-code");
  expect(section.textContent).toContain("Socket: pass");
  expect(section.textContent).toContain("As skills.example gave them on");
  // Each file opens to its text, never rendered as markup.
  fireEvent.click(screen.getByRole("button", { name: /review-code\/SKILL\.md/ }));
  expect(section.querySelector("pre")!.textContent).toBe("# Review\nRead the diff<b>carefully</b>.");
  expect(section.querySelector("b")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /review-code\/logo\.png/ }));
  expect(section.textContent).toContain("Not text: shown by its size only.");
});

test("two agents whose names read the same once written out each show their own rights", () => {
  fake.harnesses.list.mockResolvedValue([]);
  const names = ["Clerk\u200B", "Clerk⟨U+200B⟩"];
  const shown: object = {
    agents: [
      { ...upkeep, name: names[0], tables: ["Matters"] },
      { ...upkeep, name: names[1], tables: ["Clients"] },
    ],
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PluginInstallItem input={{ ...input, setup: { primitives: [], agents: names.map((name) => ({ name, harnessId: "h_1" })) } }} shown={shown} />
    </QueryClientProvider>,
  );
  const lists = screen.getAllByRole("list", { name: "What Clerk⟨U+200B⟩ may do" }).map((l) => l.textContent);
  expect(lists).toHaveLength(2);
  expect(lists[0]).toContain("Tables: Matters");
  expect(lists[1]).toContain("Tables: Clients");
});

test("where the install scans plugins, the proposed install shows its scan, live, with no choice of its own", async () => {
  fake.harnesses.list.mockResolvedValue([]);
  fake.plugins.scanOf.mockResolvedValue({ scan: { status: "pending" }, by: { name: "Scanner", contact: "scans@example.com" } });
  mount({ digest: "d".repeat(64) });
  expect(await screen.findByRole("heading", { name: "Being scanned" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /without a scan/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Scan again" })).toBeNull();
  expect(fake.plugins.scanOf.mock.calls[0]![0]).toEqual({ digest: "d".repeat(64) });
});
