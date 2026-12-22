// @vitest-environment jsdom
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { createQueryClient } from "../../lib/query-client.ts";
import "../../test/testing-library.ts";
import { agentRow } from "../../test/fixtures.ts";
import { content, draft, run, summary } from "./fixtures.ts";

vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
const { fake } = await import("../../test/fake-api.ts");
const { RunDrafts } = await import("./DraftCard.tsx");

beforeEach(() => {
  localStorage.clear();
  fake.agents.list.mockResolvedValue([agentRow({ id: "agent_1", name: "Invoice clerk" })]);
  fake.agents.people.mockResolvedValue([{ id: "user_mia", name: "Mia" }] as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function mount(openId?: string) {
  render(
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={createQueryClient()}>
        <RunDrafts run={run} openId={openId} />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}
const card = (subject = "Re: Invoice 2026-114 overdue") => screen.findByRole("article", { name: `Mail draft: ${subject}` });
const rows = (...given: Parameters<typeof summary>[0][]) => fake.deliverables.ofRun.mockResolvedValue(given.map((g) => summary(g)));

test("a card says where its draft stands in words, with its subject and first lines", async () => {
  rows(
    { id: "d1", review: { questionId: "q1", version: 1, state: "open", answeredBy: null } },
    {
      id: "d2",
      subject: "Second",
      version: 2,
      review: { questionId: "q2", version: 2, state: "reviewed", answeredBy: { type: "user", userId: "user_mia" } as never },
    },
    { id: "d3", subject: "Third", review: { questionId: "q3", version: 1, state: "changes", feedback: "Shorter", answeredBy: null } },
    { id: "d4", subject: "Fourth", state: "sent", sentAt: new Date("2026-12-05T10:52:00Z") },
    { id: "d5", subject: "Fifth", state: "gone" },
  );
  mount();
  const first = await card();
  expect(within(first).getByText("Review requested · Version 1")).toBeTruthy();
  expect(within(first).getByText(/The invoice is on its way/)).toBeTruthy();
  expect(await within(await card("Second")).findByText("Reviewed by Mia · Version 2")).toBeTruthy();
  expect(within(await card("Third")).getByText("Changes requested · Version 1")).toBeTruthy();
  expect(within(await card("Fourth")).getByText(/^Sent at /)).toBeTruthy();
  expect(within(await card("Fifth")).getByText("No longer in Gmail")).toBeTruthy();
  expect(fake.deliverables.get).not.toHaveBeenCalled();
});

test("Open expands the draft in place and Close folds it back to the same button; Escape closes too", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft());
  mount();
  const article = await card();
  await userEvent.click(within(article).getByRole("button", { name: "Open" }));
  const close = within(article).getByRole("button", { name: "Close" });
  expect(close.getAttribute("aria-expanded")).toBe("true");
  expect(await within(article).findByLabelText("Subject")).toBeTruthy();
  // The draft takes the focus, so a keyboard user lands on it.
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Draft: Re: Invoice 2026-114 overdue");
  await userEvent.click(close);
  expect(within(article).queryByLabelText("Subject")).toBeNull();
  expect(document.activeElement).toBe(within(article).getByRole("button", { name: "Open" }));
  await userEvent.click(within(article).getByRole("button", { name: "Open" }));
  await within(article).findByLabelText("Subject");
  await userEvent.keyboard("{Escape}");
  expect(within(article).queryByLabelText("Subject")).toBeNull();
  expect(document.activeElement).toBe(within(article).getByRole("button", { name: "Open" }));
});

test("a draft the Inbox asked for opens by itself", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft());
  mount("dlv_1");
  expect(await screen.findByLabelText("Subject")).toBeTruthy();
});

test("editing keeps the edits in the browser, saving names the version and clears them", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft());
  fake.deliverables.save.mockResolvedValue({ version: 2 });
  mount("dlv_1");
  const subject = await screen.findByLabelText("Subject");
  await userEvent.clear(subject);
  await userEvent.type(subject, "Re: Invoice paid");
  await userEvent.type(screen.getByLabelText("Cc"), "boss@example.com; ops@example.com");
  expect(screen.getByText("Unsaved edits")).toBeTruthy();
  expect(JSON.parse(localStorage.getItem("dispand:draft-edits:dlv_1:1")!).fields.subject).toBe("Re: Invoice paid");
  fake.deliverables.get.mockResolvedValue(
    draft({
      versions: [
        {
          version: 2,
          madeBy: "user",
          userId: "user_ana",
          createdAt: new Date("2026-12-05T10:42:00Z"),
          content: content({ subject: "Re: Invoice paid", cc: ["boss@example.com", "ops@example.com"] }),
        },
        { version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() },
      ],
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(fake.deliverables.save).toHaveBeenCalledWith(
    {
      id: "dlv_1",
      base: 1,
      edit: { to: ["client@example.com"], cc: ["boss@example.com", "ops@example.com"], bcc: [], subject: "Re: Invoice paid", body: content().body },
    },
    expect.anything(),
  );
  expect(await screen.findByText("Saved to Gmail as version 2")).toBeTruthy();
  expect(localStorage.length).toBe(0);
  expect(screen.queryByText("Unsaved edits")).toBeNull();
  // Newest first, with who made each.
  const versions = within(screen.getByRole("region", { name: "Versions" })).getAllByRole("listitem");
  expect(versions.map((v) => v.textContent)).toEqual([
    expect.stringMatching(/^Version 2 · Saved by Ana at /),
    expect.stringMatching(/^Version 1 · Created by Invoice clerk at /),
  ]);
});

test("edits kept by this browser are restored with a notice, and Discard forgets them", async () => {
  rows({});
  localStorage.setItem(
    "dispand:draft-edits:dlv_1:1",
    JSON.stringify({
      base: 1,
      at: new Date("2026-12-05T10:38:00Z").getTime(),
      fields: { to: "client@example.com", cc: "", bcc: "", subject: "Mine", body: "x" },
    }),
  );
  fake.deliverables.get.mockResolvedValue(draft());
  mount("dlv_1");
  expect((await screen.findByLabelText<HTMLInputElement>("Subject")).value).toBe("Mine");
  expect(screen.getByText(/^Unsaved edits from .* restored\.$/)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Subject")).value).toBe("Re: Invoice 2026-114 overdue");
  expect(localStorage.length).toBe(0);
  expect(screen.queryByText(/restored/)).toBeNull();
});

test("edits on an older version meet the newer one as a conflict: both ways keep the choice with the person", async () => {
  rows({});
  localStorage.setItem(
    "dispand:draft-edits:dlv_1:1",
    JSON.stringify({ base: 1, at: Date.now(), fields: { to: "client@example.com", cc: "", bcc: "", subject: "Mine", body: "x" } }),
  );
  fake.deliverables.get.mockResolvedValue(
    draft({
      versions: [
        { version: 2, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:44:00Z"), content: content({ subject: "Theirs" }) },
        { version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() },
      ],
    }),
  );
  fake.deliverables.save.mockResolvedValue({ version: 3 });
  mount("dlv_1");
  expect(await screen.findByText(/^Version 2 was saved by Invoice clerk at /)).toBeTruthy();
  expect(screen.getByText("This draft changed since you opened it. Your edits are kept.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Use my edits" }));
  expect(fake.deliverables.save).toHaveBeenCalledWith(
    expect.objectContaining({ base: 2, edit: expect.objectContaining({ subject: "Mine" }) }),
    expect.anything(),
  );
});

test("Use version N discards the edits", async () => {
  rows({});
  localStorage.setItem(
    "dispand:draft-edits:dlv_1:1",
    JSON.stringify({ base: 1, at: Date.now(), fields: { to: "client@example.com", cc: "", bcc: "", subject: "Mine", body: "x" } }),
  );
  fake.deliverables.get.mockResolvedValue(
    draft({
      versions: [
        { version: 2, madeBy: "mailbox", userId: null, createdAt: new Date("2026-12-05T10:40:00Z"), content: content({ subject: "From Gmail" }) },
        { version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() },
      ],
    }),
  );
  mount("dlv_1");
  await userEvent.click(await screen.findByRole("button", { name: "Use version 2" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Subject")).value).toBe("From Gmail");
  expect(localStorage.length).toBe(0);
  expect(fake.deliverables.save).not.toHaveBeenCalled();
});

const asked = {
  questionId: "q1",
  version: 1,
  askedAt: new Date("2026-12-05T10:31:00Z"),
  addresseeId: "user_ana",
  message: "Please check the tone.",
};

test("someone the request isn't for reads whom it waits for, with no way to answer it", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ review: asked, isAddressee: false }));
  mount("dlv_1");
  expect(await screen.findByText(/asked Ana to review this draft/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark reviewed" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
});

test("the review answer waits on unsaved edits, then marks the version read, or sends feedback to the agent", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ review: asked }));
  fake.deliverables.answerReview.mockResolvedValue(undefined as never);
  mount("dlv_1");
  expect(await screen.findByText("Invoice clerk asked you to review this draft.")).toBeTruthy();
  expect(screen.getByText("Please check the tone.")).toBeTruthy();
  expect(screen.getByText("Records that you read version 1. It doesn't send anything.")).toBeTruthy();
  await userEvent.type(screen.getByLabelText("Subject"), "!");
  const mark = screen.getByRole<HTMLButtonElement>("button", { name: "Mark reviewed" });
  expect(mark.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Request changes" }).disabled).toBe(true);
  expect(screen.getByText("Save or discard your edits to answer.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
  expect(mark.disabled).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Request changes" }));
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send feedback to Invoice clerk" });
  expect(send.disabled).toBe(true);
  await userEvent.type(screen.getByLabelText("What should change?"), "Warmer");
  await userEvent.click(send);
  expect(fake.deliverables.answerReview).toHaveBeenCalledWith({ questionId: "q1", version: 1, decision: "changes", feedback: "Warmer" }, expect.anything());
  await userEvent.click(mark);
  expect(fake.deliverables.answerReview).toHaveBeenLastCalledWith({ questionId: "q1", version: 1, decision: "reviewed" }, expect.anything());
  // Marking reviewed sends nothing.
  expect(fake.deliverables.send).not.toHaveBeenCalled();
});

test("a request for an older version says so", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(
    draft({
      review: asked,
      versions: [
        { version: 3, madeBy: "user", userId: "user_ana", createdAt: new Date("2026-12-05T10:42:00Z"), content: content() },
        { version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() },
      ],
    }),
  );
  mount("dlv_1");
  expect(await screen.findByText("You're reading version 3; the request was for version 1.")).toBeTruthy();
  expect(screen.getByText("Records that you read version 3. It doesn't send anything.")).toBeTruthy();
});

test("Send… confirms with the version, the account, every recipient and the review state, and only then sends", async () => {
  rows({});
  const reviewed = { questionId: "q1", state: "reviewed" as const, at: new Date("2026-12-05T10:45:00Z"), by: { type: "user", userId: "user_mia" } as never };
  fake.deliverables.get.mockResolvedValue(
    draft({
      versions: [
        {
          version: 3,
          madeBy: "user",
          userId: "user_ana",
          createdAt: new Date("2026-12-05T10:42:00Z"),
          content: content({ to: ["client@example.com"], cc: ["boss@example.com"], bcc: ["archive@example.com"] }),
          review: reviewed,
        },
      ],
    }),
  );
  fake.deliverables.send.mockResolvedValue({ sentAt: new Date("2026-12-05T10:52:00Z") });
  mount("dlv_1");
  await userEvent.click(await screen.findByRole("button", { name: "Send…" }));
  const dialog = await screen.findByRole("dialog", { name: "Send this email?" });
  expect(within(dialog).getByText("Version 3, from office@firm.example, to:")).toBeTruthy();
  const listed = within(dialog)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(listed).toEqual(["Toclient@example.com", "Ccboss@example.com", "Bccarchive@example.com"]);
  expect(within(dialog).getByText(/^Reviewed by Mia at /)).toBeTruthy();
  expect(fake.deliverables.send).not.toHaveBeenCalled();
  // Keep editing closes it and sends nothing.
  await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
  expect(fake.deliverables.send).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Send…" }));
  fake.deliverables.get.mockResolvedValue(draft({ state: "sent", sentAt: new Date("2026-12-05T10:52:00Z") }));
  await userEvent.click(await screen.findByRole("button", { name: "Send email" }));
  expect(fake.deliverables.send).toHaveBeenCalledWith({ id: "dlv_1", version: 3 }, expect.anything());
  expect(await screen.findByText(/^Sent at .* The draft is no longer in Gmail's drafts\.$/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send…" })).toBeNull();
});

test("Send waits on unsaved edits, and a version changed in Gmail says it wasn't reviewed since", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(
    draft({ versions: [{ version: 2, madeBy: "mailbox", userId: null, createdAt: new Date("2026-12-05T10:40:00Z"), content: content() }] }),
  );
  mount("dlv_1");
  const send = await screen.findByRole<HTMLButtonElement>("button", { name: "Send…" });
  await userEvent.type(screen.getByLabelText("Subject"), "!");
  expect(send.disabled).toBe(true);
  expect(screen.getByText("Save or discard your edits to send.")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
  await userEvent.click(send);
  expect(within(await screen.findByRole("dialog")).getByText("Not reviewed since it changed in Gmail")).toBeTruthy();
});

test("someone who didn't sign the tool in reads the draft and sees who can send", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ isSigner: false }));
  mount("dlv_1");
  expect(await screen.findByText("Only Ana can send from office@firm.example.")).toBeTruthy();
  expect(screen.queryByLabelText("Subject")).toBeNull();
  expect(screen.getByText("Re: Invoice 2026-114 overdue", { selector: "dd" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send…" })).toBeNull();
});

test("with nobody signed in, it says nobody can send", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ isSigner: false, signer: null }));
  mount("dlv_1");
  expect(await screen.findByText("Nobody can send from office@firm.example until the Gmail tool is signed in again.")).toBeTruthy();
});

test("a card the address asks for after it is shown opens then, and a sent elsewhere one says so", async () => {
  rows({}, { id: "d2", subject: "Elsewhere", state: "sentElsewhere", sentAt: null });
  const ui = (openId?: string) => (
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={client}>
        <RunDrafts run={run} openId={openId} />
      </QueryClientProvider>
    </I18nextProvider>
  );
  const client = createQueryClient();
  fake.deliverables.get.mockResolvedValue(draft({}));
  const { rerender } = render(ui());
  expect(within(await card()).getByRole("button", { name: "Open" })).toBeTruthy();
  expect(within(await card("Elsewhere")).getByText(/^Sent from Gmail at/)).toBeTruthy();
  rerender(ui("dlv_1"));
  expect(await within(await card()).findByRole("button", { name: "Close" })).toBeTruthy();
});

test("a closed card says a formatted draft is sent from Gmail; an editable one says nothing of it", async () => {
  rows({ id: "d1", editable: false }, { id: "d2", subject: "Plain" });
  mount();
  expect(within(await card()).getByText(/Send it from Gmail\./)).toBeTruthy();
  expect(within(await card("Plain")).queryByText(/Send it from Gmail/)).toBeNull();
});

test("a formatted draft is read-only: reviewed here, sent from Gmail", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(
    draft({
      editable: false,
      review: asked,
      versions: [{ version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content({ html: true }) }],
    }),
  );
  mount("dlv_1");
  expect(await screen.findByText(/formatting or attachments Dispand can't edit/)).toBeTruthy();
  expect(screen.queryByLabelText("Subject")).toBeNull();
  expect(screen.queryByRole("button", { name: "Send…" })).toBeNull();
  expect(screen.getByText("Send it from Gmail.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open in Gmail" }).getAttribute("href")).toBe("https://mail.google.com/mail/?authuser=office%40firm.example#drafts");
  // It can still be reviewed.
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Mark reviewed" }).disabled).toBe(false);
});

test("a sign-in that expired keeps the edits and holds Save, Send and the answer", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ stale: "signIn", review: asked }));
  mount("dlv_1");
  expect(await screen.findByText("Gmail needs you to sign in again as office@firm.example. Your edits are kept.")).toBeTruthy();
  await userEvent.type(screen.getByLabelText("Subject"), "!");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send…" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Mark reviewed" }).disabled).toBe(true);
});

test("someone else's expired sign-in names them, and an unreachable Gmail offers Retry", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft({ stale: "signIn", isSigner: false }));
  mount("dlv_1");
  expect(await screen.findByText("Gmail needs Ana to sign in again as office@firm.example.")).toBeTruthy();
  cleanup();
  fake.deliverables.get.mockResolvedValue(draft({ stale: "unreachable" }));
  mount("dlv_1");
  expect(await screen.findByText(/^Couldn't reach Gmail\. Showing version 1 as saved at /)).toBeTruthy();
  fake.deliverables.get.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(fake.deliverables.get).toHaveBeenCalledTimes(1);
});

test("content removed after the retention period leaves the versions and says so", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(
    draft({ editable: false, versions: [{ version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: null }] }),
  );
  mount("dlv_1");
  expect(await screen.findByText("Content removed after the retention period.")).toBeTruthy();
  expect(screen.getByRole("region", { name: "Versions" })).toBeTruthy();
});

test("a refused save shows Gmail's words and keeps the edits", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft());
  fake.deliverables.save.mockRejectedValue(Object.assign(new Error("Gmail refused it. Nothing changed."), { data: { key: "deliverables.refused" } }));
  mount("dlv_1");
  await userEvent.type(await screen.findByLabelText("Subject"), "!");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Gmail refused it. Nothing changed.");
  expect(localStorage.length).toBe(1);
});

test("a comma typed after an address stays in the field, and the card says which version was reviewed", async () => {
  rows({ review: { questionId: "q1", version: 1, state: "reviewed", answeredBy: null }, version: 2 });
  fake.deliverables.get.mockResolvedValue(draft());
  mount();
  expect(await screen.findByText("Reviewed · Version 1")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  const to = await screen.findByLabelText<HTMLInputElement>("To");
  await userEvent.type(to, ", ");
  expect(to.value).toBe("client@example.com, ");
  // Not yet an edit: nothing to save, nothing kept.
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  await userEvent.type(to, "ops@example.com");
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
});

test("a version that arrives while the confirmation is open is never the one sent", async () => {
  rows({});
  fake.deliverables.get.mockResolvedValue(draft());
  fake.deliverables.send.mockResolvedValue({ sentAt: new Date() });
  mount("dlv_1");
  await userEvent.click(await screen.findByRole("button", { name: "Send…" }));
  const dialog = await screen.findByRole("dialog");
  fake.deliverables.get.mockResolvedValue(
    draft({
      versions: [
        { version: 2, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:44:00Z"), content: content({ to: ["other@example.com"] }) },
        { version: 1, madeBy: "job", userId: null, createdAt: new Date("2026-12-05T10:31:00Z"), content: content() },
      ],
    }),
  );
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  expect(await within(dialog).findByText("This draft changed since you confirmed. Nothing was sent.")).toBeTruthy();
  // It still lists what was confirmed, and sends nothing.
  expect(within(dialog).getByText("client@example.com")).toBeTruthy();
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Send email" }).disabled).toBe(true);
  expect(fake.deliverables.send).not.toHaveBeenCalled();
});

test("another run's cards never stay under a run while its own are read", async () => {
  fake.deliverables.ofRun.mockImplementation(({ runId }) => (runId === "run_1" ? Promise.resolve([summary()]) : new Promise(() => {})));
  const client = createQueryClient();
  const ui = (id: string) => (
    <I18nextProvider i18n={createI18n("en")}>
      <QueryClientProvider client={client}>
        <RunDrafts run={{ ...(run as object), run: { id, status: "running", agentId: "agent_1" } } as never} />
      </QueryClientProvider>
    </I18nextProvider>
  );
  const { rerender } = render(ui("run_1"));
  await card();
  rerender(ui("run_2"));
  expect(screen.queryByRole("article")).toBeNull();
});
