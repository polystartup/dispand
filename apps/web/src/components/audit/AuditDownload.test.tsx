// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { permissionsAt } from "../../test/permissions.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("../../lib/workspace.tsx", () => ({
  useWorkspaces: () => ({
    workspaces: [],
    current: { organizationId: "org_1", workspaceId: "ws_1", name: "Nord & Sud", role: "manager", permissions: permissionsAt("manager") },
  }),
}));
const { fake } = await import("../../test/fake-api.ts");
const { AuditFilters } = await import("./AuditFilters.tsx");
const { createI18n } = await import("../../lib/i18n.ts");

const row = {
  at: "2026-11-12T08:30:00.123456Z",
  actorType: "user" as const,
  actorName: "Ada",
  action: "profile.signedIn" as const,
  resourceType: "user" as const,
  resourceId: "u1",
  result: "ok" as const,
  traceId: null,
};
let blobs: Blob[];
let names: string[];

beforeEach(() => {
  blobs = [];
  names = [];
  fake.agents.list.mockResolvedValue([]);
  fake.workspace.people.mockResolvedValue([
    { userId: "u1", name: "Ada", email: "a@example.com", twoFactor: false, role: "manager" },
    { userId: "u2", name: "Bo", email: "b@example.com", twoFactor: false, role: "member" },
  ] as never);
  URL.createObjectURL = vi.fn((b: Blob) => (blobs.push(b), "blob:test"));
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fake.audit.download.mockReset();
});

function mount(value: Record<string, string> = {}, lang = "en") {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nextProvider i18n={createI18n(lang as "en")}>
        <AuditFilters value={value} onChange={vi.fn()} />
      </I18nextProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}
// The first status line is the step's; the second holds the cap message.
const findStatus = () => screen.findAllByRole("status").then((all) => all[0]!);
const choose = async (user: ReturnType<typeof userEvent.setup>, item: string | RegExp) => {
  await user.click(screen.getByRole("button", { name: "Download" }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
};

test("the menu offers both formats, and a CSV downloads through a blob address that is revoked", async () => {
  fake.audit.download.mockResolvedValue({ rows: [row], more: false });
  const user = mount();
  expect(screen.getByRole("button", { name: "Download" }).getAttribute("aria-haspopup")).toBe("menu");
  await user.click(screen.getByRole("button", { name: "Download" }));
  expect(screen.getByRole("menuitem", { name: "JSON Lines (for other systems)" })).toBeTruthy();
  await user.click(screen.getByRole("menuitem", { name: "CSV (for spreadsheets)" }));
  expect(await findStatus()).toHaveProperty("textContent", "Downloaded 1 row.");
  expect(names).toEqual([`audit-nord-sud-${new Date().toISOString().slice(0, 10)}.csv`]);
  // `text()` drops the mark: read the bytes.
  expect([...new Uint8Array(await blobs[0]!.arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
});

test("while preparing, the button stays focusable, is aria-disabled and aria-busy, and the status says so", async () => {
  let finish!: (v: { rows: never[]; more: boolean }) => void;
  fake.audit.download.mockReturnValue(new Promise((r) => (finish = r)) as never);
  const user = mount();
  await choose(user, /^CSV/);
  const button = screen.getByRole("button", { name: "Download" });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(screen.getAllByRole("status")[0]!.textContent).toBe("Preparing the download…");
  button.focus();
  expect(document.activeElement).toBe(button);
  await user.click(button);
  expect(screen.queryByRole("menuitem")).toBeNull();
  finish({ rows: [], more: false });
  await waitFor(() => expect(button.getAttribute("aria-busy")).toBe("false"));
});

test("JSON Lines downloads a .jsonl file with a plural count in the interface's language", async () => {
  fake.audit.download.mockResolvedValue({ rows: [row, row], more: false });
  const user = mount({}, "fr");
  await user.click(screen.getByRole("button", { name: "Télécharger" }));
  await user.click(await screen.findByRole("menuitem", { name: "JSON Lines (pour d’autres systèmes)" }));
  expect((await findStatus()).textContent).toBe("2 lignes téléchargées.");
  expect(names[0]).toMatch(/\.jsonl$/);
});

test("more rows than the cap: the file name says newest-10000 and a message stays until dismissed", async () => {
  fake.audit.download.mockResolvedValue({ rows: [row], more: true });
  const user = mount();
  await choose(user, /^CSV/);
  expect(names[0]).toMatch(/-newest-10000\.csv$/);
  expect(await screen.findByText("Downloaded the newest 10,000 rows. Narrow the filters to get the rest.")).toBeTruthy();
  expect(screen.getByText(/newest 10,000/).closest("[role=status]")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText(/newest 10,000/)).toBeNull();
});

test("a capped download followed by an empty one shows only the empty message", async () => {
  fake.audit.download.mockResolvedValueOnce({ rows: [row], more: true });
  const user = mount();
  await choose(user, /^CSV/);
  await screen.findByText(/newest 10,000/);
  fake.audit.download.mockResolvedValueOnce({ rows: [], more: false });
  await choose(user, /^CSV/);
  await screen.findByText("No rows match these filters. Nothing was downloaded.");
  expect(screen.queryByText(/newest 10,000/)).toBeNull();
});

test("nothing matching makes no file", async () => {
  fake.audit.download.mockResolvedValue({ rows: [], more: false });
  const user = mount();
  await choose(user, /^CSV/);
  expect((await findStatus()).textContent).toBe("No rows match these filters. Nothing was downloaded.");
  expect(blobs).toEqual([]);
});

test("a failure and an ended session each have their words", async () => {
  fake.audit.download.mockRejectedValueOnce(new Error("boom"));
  const user = mount();
  await choose(user, /^CSV/);
  expect((await findStatus()).textContent).toBe("We couldn’t prepare the download. Try again.");
  fake.audit.download.mockRejectedValueOnce(new ORPCError("UNAUTHORIZED"));
  await choose(user, /^CSV/);
  await waitFor(() => expect(screen.getAllByRole("status")[0]!.textContent).toBe("Your session ended. Sign in again, then download again."));
});

test("the Person filter lists the workspace's people, and the download gets the person with the other filters", async () => {
  fake.audit.download.mockResolvedValue({ rows: [], more: false });
  const user = mount({ userId: "u2", result: "ok" });
  await screen.findByRole("option", { name: "Bo" });
  const person = screen.getByLabelText<HTMLSelectElement>("Person");
  expect(person.value).toBe("u2");
  expect([...person.options].map((o) => o.text)).toEqual(["Everyone", "Ada", "Bo"]);
  await choose(user, /^CSV/);
  expect(fake.audit.download).toHaveBeenCalledWith({ userId: "u2", result: "ok" });
});

test("a Person filter for someone who left shows them as a former member, not as Everyone", async () => {
  fake.workspace.people.mockResolvedValue([{ userId: "u1", name: "Ada", email: "a@example.com", twoFactor: false, role: "manager" }] as never);
  mount({ userId: "gone" });
  await screen.findByRole("option", { name: "Ada" });
  const person = screen.getByLabelText<HTMLSelectElement>("Person");
  expect(person.value).toBe("gone");
  expect([...person.options].map((o) => o.text)).toEqual(["Everyone", "Ada", "A former member"]);
});
