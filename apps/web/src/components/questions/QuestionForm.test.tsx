// @vitest-environment jsdom
import { say } from "@dispand/domain/messages/index.ts";
import type { Answer, QuestionPayload } from "@dispand/runner-protocol";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { QuestionForm } from "./QuestionForm.tsx";
import type { ProposalView } from "./ProposalItems.tsx";

afterEach(cleanup);

function setup(payload: QuestionPayload, extra: { orphaned?: boolean; busy?: boolean; error?: string } = {}) {
  const onAnswer = vi.fn<(a: Answer) => void>();
  render(<QuestionForm question={{ payload, orphaned: extra.orphaned }} onAnswer={onAnswer} busy={extra.busy} error={extra.error} />);
  return { onAnswer, user: userEvent.setup() };
}

const choice: QuestionPayload = {
  kind: "choice",
  questions: [
    { question: "Which tone?", header: "Tone", options: [{ label: "Formal", description: "Like a letter" }, { label: "Casual" }], multiSelect: false },
  ],
};

test("choice renders options with descriptions and returns the label", async () => {
  const { onAnswer, user } = setup(choice);
  expect(screen.getByText("Like a letter")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send answer" }).hasAttribute("disabled")).toBe(true);
  await user.click(screen.getByRole("radio", { name: /Formal/ }));
  await user.click(screen.getByRole("button", { name: "Send answer" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "choice", answers: { "Which tone?": "Formal" } });
});

test("invisible characters are written out and said, and the answer keeps the label as it came", async () => {
  const hidden = "Formal\u200B\u{E0041}";
  const { onAnswer, user } = setup({
    kind: "choice",
    questions: [{ question: "Which\u202E tone?", header: "Tone", options: [{ label: hidden }, { label: "Casual" }], multiSelect: false }],
  });
  expect(screen.getByText("Which⟨U+202E⟩ tone?")).toBeTruthy();
  expect(screen.getByRole("note").textContent).toMatch(/characters that show as nothing/);
  await user.click(screen.getByRole("radio", { name: /Formal⟨U\+200B⟩⟨U\+E0041⟩/ }));
  await user.click(screen.getByRole("button", { name: "Send answer" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "choice", answers: { "Which\u202E tone?": hidden } });
});

test("permission input with invisible characters shows them written out", () => {
  setup({ kind: "permission", toolName: "Bash", input: { command: "ls\u2066 -la" }, canAlwaysAllow: false });
  expect(document.body.textContent).toContain("ls⟨U+2066⟩ -la");
  expect(document.body.textContent).not.toContain("\u2066");
});

test("choice: free text is the Other answer, multi-select returns a list", async () => {
  const first = setup(choice);
  await first.user.type(screen.getByLabelText("Other: Which tone?"), "Playful");
  await first.user.click(screen.getByRole("button", { name: "Send answer" }));
  expect(first.onAnswer).toHaveBeenCalledWith({ kind: "choice", answers: { "Which tone?": "Playful" } });
  cleanup();

  const multi: QuestionPayload = {
    kind: "choice",
    questions: [{ question: "Extras?", header: "E", options: [{ label: "Intro" }, { label: "Outro" }], multiSelect: true }],
  };
  const second = setup(multi);
  await second.user.click(screen.getByRole("checkbox", { name: /Intro/ }));
  await second.user.click(screen.getByRole("checkbox", { name: /Outro/ }));
  await second.user.click(screen.getByRole("button", { name: "Send answer" }));
  expect(second.onAnswer).toHaveBeenCalledWith({ kind: "choice", answers: { "Extras?": ["Intro", "Outro"] } });
});

test("permission shows the tool and offers Always allow only when it can", async () => {
  const { onAnswer, user } = setup({ kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: true });
  expect(screen.getByText("Bash")).toBeTruthy();
  await user.type(screen.getByLabelText("Message to the agent"), "Careful");
  await user.click(screen.getByRole("button", { name: "Always allow" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow-always", message: "Careful" });
  cleanup();
  setup({ kind: "permission", toolName: "Bash", input: "ls", canAlwaysAllow: false });
  expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
});

test("a trial's approval is tagged Trial, says a yes happens for real, and answers with Do it for real or Skip", async () => {
  const onAnswer = vi.fn<(a: Answer) => void>();
  const payload: QuestionPayload = { kind: "permission", toolName: "request_approval", input: { message: "Add the lead." }, canAlwaysAllow: false };
  render(<QuestionForm question={{ payload, trial: true }} onAnswer={onAnswer} />);
  expect(screen.getByText("Trial")).toBeTruthy();
  const doIt = screen.getByRole("button", { name: "Do it for real" });
  expect(document.getElementById(doIt.getAttribute("aria-describedby")!)!.textContent).toContain(
    "Nothing happens unless you choose Do it for real, and then it really happens. If you skip it, the agent goes on without it.",
  );
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Skip" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "deny" });
  await user.click(doIt);
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision: "allow" });
});

test("an approval with no words of its own says who asks and never a tool's name, and Approve answers it", async () => {
  const payload: QuestionPayload = { kind: "permission", toolName: "request_approval", input: { proposal: "prop_1" }, canAlwaysAllow: false };
  const proposal: ProposalView = { id: "prop_1", status: "asked", from: "Lea", setup: "Mail desk", items: [], names: {} };
  const onAnswer = vi.fn<(a: Answer) => void>();
  render(<QuestionForm question={{ payload, proposalId: "prop_1", proposal }} onAnswer={onAnswer} />);
  expect(screen.getByText(/Lea asks you to approve what their “Mail desk” setup needs from a manager/)).toBeTruthy();
  expect(screen.queryByText(/request_approval/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Approve" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow" });
});

test("a plugin update's Approval, outside its own card, says so in words", () => {
  setup({ kind: "permission", toolName: "plugin_update", input: { pluginId: "plugin_1" }, canAlwaysAllow: false });
  expect(screen.getByText("A plugin has an update waiting for your answer.")).toBeTruthy();
  expect(screen.queryByText(/plugin_update/)).toBeNull();
});

test("confirm-outputs: Go ahead confirms, Not yet returns confirmed false with feedback", async () => {
  const { onAnswer, user } = setup({ kind: "confirm-outputs", values: { idea: "notes" } });
  expect(screen.getByText("idea")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Go ahead" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "confirm-outputs", confirmed: true });
  await user.type(screen.getByLabelText("Feedback"), "Add the audience");
  await user.click(screen.getByRole("button", { name: "Not yet" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "confirm-outputs", confirmed: false, feedback: "Add the audience" });
});

test("a legacy empty-output confirmation remains answerable without a special chat-ending variant", async () => {
  const { onAnswer, user } = setup({ kind: "confirm-outputs", values: {} });
  expect(screen.getByText("The agent has what it needs. Go ahead with these?")).toBeTruthy();
  expect(screen.queryByText(/End this chat/)).toBeNull();
  expect(screen.queryByRole("term")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Go ahead" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "confirm-outputs", confirmed: true });
});

test.each<[string, QuestionPayload, string]>([
  ["a choice", choice, "Which tone?"],
  ["a permission", { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: true }, "Bash"],
  ["a confirmation", { kind: "confirm-outputs", values: { total: "12" } }, "12"],
])("%s someone else answers shows what is asked, with nothing to press or fill in", (_, payload, shown) => {
  render(<QuestionForm question={{ payload }} onAnswer={undefined} />);
  expect(screen.getByText(shown)).toBeTruthy();
  for (const role of ["button", "radio", "checkbox", "textbox"]) expect(screen.queryByRole(role)).toBeNull();
});

test("busy disables the buttons, the error and the restart note show", () => {
  setup({ kind: "confirm-outputs", values: {} }, { busy: true, error: "Already answered", orphaned: true });
  expect(screen.getByRole("button", { name: "Go ahead" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toBe("Already answered");
  expect(screen.getByText(/agent was restarted/)).toBeTruthy();
});

test("a checkpoint names its root, Jobs and agents, and answers go on, don't ask again or stop", async () => {
  const payload: QuestionPayload = {
    kind: "permission",
    toolName: "checkpoint",
    input: { rootKind: "schedule", jobs: 100, agents: ["Clerk", "Auditor"], since: "2026-11-11T09:00:00.000Z" },
    canAlwaysAllow: true,
  };
  const onAnswer = vi.fn<(a: Answer) => void>();
  render(<QuestionForm question={{ payload, rootId: "root_1" }} onAnswer={onAnswer} />);
  expect(screen.getByText(/^A schedule has led to/).textContent).toContain("100 Jobs");
  expect(screen.getByText("Agents: Clerk and Auditor")).toBeTruthy();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Go on" }));
  await user.click(screen.getByRole("button", { name: "Don't ask again for this goal" }));
  await user.click(screen.getByRole("button", { name: "Stop this work" }));
  expect(onAnswer.mock.calls.map(([a]) => a)).toEqual([
    { kind: "permission", decision: "allow" },
    { kind: "permission", decision: "allow-always" },
    { kind: "permission", decision: "deny" },
  ]);
  cleanup();
  // The same tool name from an agent's own prompt is an ordinary permission: only the row's root makes a checkpoint.
  render(<QuestionForm question={{ payload }} onAnswer={onAnswer} />);
  expect(screen.queryByRole("button", { name: "Go on" })).toBeNull();
  expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
});

test("the bound of model calls says the calls and the spend, and answers go on or stop: the Job's, or a chat's turn", async () => {
  const payload: QuestionPayload = {
    kind: "permission",
    toolName: "turn_limit",
    input: { calls: 50, spentMicros: 840_000, chat: false },
    canAlwaysAllow: false,
  };
  const { onAnswer, user } = setup(payload);
  expect(screen.getByText(/^The agent has made/).textContent).toBe(
    "The agent has made 50 model calls in this turn and spent $0.84 so far. It waits until you say whether it goes on.",
  );
  await user.click(screen.getByRole("button", { name: "Go on" }));
  await user.click(screen.getByRole("button", { name: "Stop this Job" }));
  expect(onAnswer.mock.calls.map(([a]) => a)).toEqual([
    { kind: "permission", decision: "allow" },
    { kind: "permission", decision: "deny" },
  ]);
  cleanup();
  // Nothing spent (an endpoint that doesn't charge): no amount; in a chat, Stop ends the turn.
  setup({ ...payload, input: { calls: 50, spentMicros: 0, chat: true } });
  expect(screen.getByText(/^The agent has made/).textContent).not.toContain("spent");
  expect(screen.getByRole("button", { name: "Stop this turn" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
});

test.each(["allow", "deny"] as const)("a scoped %s sends the selected owner choice, and Just this call sends none", async (decision) => {
  const onAnswer = vi.fn();
  render(
    <QuestionForm
      question={{
        payload: { kind: "permission", toolName: "mcp__mail__draft", input: {}, canAlwaysAllow: true },
        remember: { scopes: ["run", "always"], label: "Mail: draft" },
      }}
      onAnswer={onAnswer}
    />,
  );
  const user = userEvent.setup();
  expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
  // The lasting choice says who will read it.
  expect(
    screen.getByRole("radio", {
      name: "Remember this for this and all future runs",
      description: "This rule, with any command in it, shows on the agent's page, where everyone in the workspace can read it.",
    }),
  ).toBeTruthy();
  await user.click(screen.getByLabelText("Remember this for this run only"));
  await user.click(screen.getByRole("button", { name: decision === "allow" ? "Allow" : "Deny" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision, remember: "run" });
  await user.click(screen.getByLabelText("Remember this for this and all future runs"));
  await user.click(screen.getByRole("button", { name: decision === "allow" ? "Allow" : "Deny" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision, remember: "always" });
  await user.click(screen.getByLabelText("Just this call"));
  await user.click(screen.getByRole("button", { name: decision === "allow" ? "Allow" : "Deny" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision });
});

test("a run-only offer has no future-run option", () => {
  render(
    <QuestionForm
      question={{
        payload: { kind: "permission", toolName: "mcp__mail__draft", input: {}, canAlwaysAllow: false },
        remember: { scopes: ["run"], label: "Mail: draft" },
      }}
      onAnswer={() => {}}
    />,
  );
  expect(screen.getByLabelText("Remember this for this run only")).toBeTruthy();
  expect(screen.queryByLabelText("Remember this for this and all future runs")).toBeNull();
  expect(screen.queryByText(/everyone in the workspace can read/)).toBeNull();
});

test("Codex remembers Allow while Deny applies only to the current call", async () => {
  const onAnswer = vi.fn();
  render(
    <QuestionForm
      question={{
        payload: { kind: "permission", toolName: "Shell", input: { command: "npm test" }, canAlwaysAllow: true },
        remember: { scopes: ["run", "always"], label: 'Shell:["npm","test"]', decisions: ["allow"] },
      }}
      onAnswer={onAnswer}
    />,
  );
  const user = userEvent.setup();
  expect(screen.getByText("Deny applies only to this call.")).toBeTruthy();
  await user.click(screen.getByLabelText("Remember this for this and all future runs"));
  await user.click(screen.getByRole("button", { name: "Allow" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision: "allow", remember: "always" });
  await user.click(screen.getByRole("button", { name: "Deny" }));
  expect(onAnswer).toHaveBeenLastCalledWith({ kind: "permission", decision: "deny" });
});

test("a checkpoint is one whole French sentence per root kind, the generic one for an absent or unknown kind", async () => {
  const sentences = {
    user: "Un lancement de votre part a mené à",
    chat: "Votre message dans une conversation a mené à",
    schedule: "Une planification a mené à",
    event: "Un changement dans une table a mené à",
    poll: "Un élément trouvé par une interrogation a mené à",
    unknown: "Le travail de vos agents a mené à",
    none: "Le travail de vos agents a mené à",
  };
  for (const [kind, start] of Object.entries(sentences)) {
    const input = { ...(kind === "none" ? {} : { rootKind: kind }), jobs: 1, agents: ["Clerk", "Auditor"], since: "2026-11-11T09:00:00.000Z" };
    const payload: QuestionPayload = { kind: "permission", toolName: "checkpoint", input, canAlwaysAllow: true };
    render(
      <I18nextProvider i18n={createI18n("fr")}>
        <QuestionForm question={{ payload, rootId: "root_1" }} onAnswer={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByText(new RegExp(`^${start}`)).textContent).toMatch(/1 Job depuis le 11 nov\. 2026/);
    expect(screen.getByText("Agents : Clerk et Auditor")).toBeTruthy();
    cleanup();
  }
});

test("a call's input takes keyboard focus only when it is longer than its box", () => {
  const payload: QuestionPayload = { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
  setup(payload);
  expect(screen.getByLabelText("Tool input").hasAttribute("tabindex")).toBe(false);
  cleanup();
  const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600);
  const box = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(224);
  setup(payload);
  expect(screen.getByLabelText("Tool input").getAttribute("tabindex")).toBe("0");
  tall.mockRestore();
  box.mockRestore();
});

test.each([
  ["en", "You haven't allowed this agent to use your Mail account yet. If you allow this call, it can use the account from now on, in your own conversations."],
  [
    "fr",
    "Vous n’avez pas encore autorisé cet agent à utiliser votre compte Mail. Si vous autorisez cet appel, il pourra utiliser le compte désormais, dans vos propres conversations.",
  ],
] as const)("an agent's first use of a private account says what Allow means, under the action's description (%s)", async (language, said) => {
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__mail_send", input: {}, canAlwaysAllow: false };
  const about = { tool: "Mail", action: "send", description: "Sends an email.", note: say("questions.ownAccount", { name: "Mail" }) };
  const i18n = createI18n(language);
  const form = (question: Parameters<typeof QuestionForm>[0]["question"]) => (
    <I18nextProvider i18n={i18n}>
      <QuestionForm question={question} onAnswer={vi.fn()} />
    </I18nextProvider>
  );
  const { rerender } = render(form({ payload, about }));
  const note = screen.getByText(said);
  expect(screen.getByText(language === "en" ? "Mail · send · with your account" : "Mail · send · avec votre compte")).toBeTruthy();
  expect(screen.getByText("Sends an email.").compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  // Any other question of the tool has none.
  rerender(form({ payload, about: { ...about, note: undefined } }));
  expect(screen.queryByText(said)).toBeNull();
  expect(screen.queryByText(/with your account|avec votre compte/)).toBeNull();
});

test("a publish_branch Approval shows the staged commits, files and flags it lands, and only Deny once the push is gone", async () => {
  const input = { repository: "acme/api", branch: "dispand/hello", staged: "push_01", pull_request: { base: "main", title: "Say hello", draft: true } };
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__github_publish_branch", input, canAlwaysAllow: false };
  const about = { tool: "GitHub", action: "publish_branch", description: "Pushes a staged branch." };
  const publish = {
    repository: "acme/api",
    branch: "dispand/hello",
    oldSha: null,
    newSha: "b".repeat(40),
    checkedAt: null,
    summary: {
      commits: [{ sha: "a".repeat(40), subject: "Say hello", author: "Agent" }],
      commitCount: 3,
      files: [
        { path: "README.md", added: 2, removed: 1, status: "M" as const },
        { path: ".github/workflows/ci.yml", added: 4, removed: 0, status: "A" as const },
        { path: "logo.png", added: null, removed: null, status: "A" as const },
        { path: "docs/old.md", from: "old.md", added: 0, removed: 0, status: "R" as const },
      ],
      fileCount: 4,
      flags: [
        { flag: "ci-config" as const, path: ".github/workflows/ci.yml" },
        { flag: "in-history" as const, path: "secret.env" },
      ],
      from: "release",
    },
    pullRequest: { base: "main", title: "Say hello", body: "Adds a\u200b greeting.", draft: true },
  };
  const onAnswer = vi.fn<(a: Answer) => void>();
  const remember = { scopes: ["run" as const, "always" as const], label: "GitHub · publish_branch" };
  const { rerender } = render(<QuestionForm question={{ payload, about, publish, remember }} onAnswer={onAnswer} />);
  // Remembering it says what that means for the pushes after this one.
  expect(screen.getByText("If you remember it, the agent's later pushes go to GitHub without anyone seeing their commits first.")).toBeTruthy();
  expect(screen.getByText("Creates the branch dispand/hello on acme/api with 3 new commits.")).toBeTruthy();
  // No check of the Job passed on this commit: said so, not left out.
  expect(screen.getByText("Not checked for this commit")).toBeTruthy();
  // No test-looking file: nothing said about the tests, rather than that they weren't touched.
  expect(screen.queryByText(/changes the tests/)).toBeNull();
  expect(
    screen.getByText(
      "It grows from release, not the default branch: it also carries what release changed, which isn't listed below except its CI configuration.",
    ),
  ).toBeTruthy();
  const [hidden, flags] = screen.getAllByRole("note");
  expect(hidden!.textContent).toContain("each is written out as ⟨U+…⟩");
  expect(flags!.textContent).toBe(
    "Look at these twiceCI configuration, which runs on the host: .github/workflows/ci.ymlChanged in a commit, not in the result: its content stays in the branch's history: secret.env",
  );
  expect(screen.getByLabelText("3 commits").textContent).toContain("aaaaaaa Say hello · Agent");
  expect(screen.getByLabelText("3 commits").textContent).toContain("And 2 older commits, not listed.");
  const files = screen.getByLabelText("4 files changed").textContent;
  expect(files).toContain("R old.md → docs/old.md +0 −0");
  expect(files).toContain("M README.md +2 −1");
  expect(files).toContain("A logo.png binary");
  expect(screen.getByText("Then opens a draft pull request from dispand/hello into main:")).toBeTruthy();
  expect(screen.getByLabelText("Pull request description").textContent).toBe("Adds a⟨U+200B⟩ greeting.");
  await userEvent.setup().click(screen.getByRole("button", { name: "Allow" }));
  expect(onAnswer).toHaveBeenCalledWith({ kind: "permission", decision: "allow" });

  // One that passed on exactly this commit: when. And one that changes the tests: read them first.
  const withCheck = [...publish.summary.flags, { flag: "check" as const, path: "src/a.test.ts" }];
  const checked = { ...publish, checkedAt: "2026-12-30T10:00:00.000Z", summary: { ...publish.summary, flags: withCheck } };
  rerender(<QuestionForm question={{ payload, about, publish: checked, remember }} onAnswer={onAnswer} />);
  expect(screen.getByText(/^The Job's check passed on this commit \(checked by Dispand, /)).toBeTruthy();
  expect(screen.getByText("This commit changes the tests or the check itself: read those files before you approve.")).toBeTruthy();
  expect(screen.getAllByRole("note")[1]!.textContent).toContain("Test, or what runs the check: src/a.test.ts");
  // Staged for the default branch: the card names it and says the commits land there with no pull request.
  expect(screen.queryByText(/default branch: these commits land there/)).toBeNull();
  const onMain = {
    ...publish,
    branch: "main",
    oldSha: "c".repeat(40),
    pullRequest: null,
    summary: { ...publish.summary, from: undefined, defaultBranch: true as const },
  };
  rerender(<QuestionForm question={{ payload, about, publish: onMain, remember }} onAnswer={onAnswer} />);
  expect(screen.getByText("Adds 3 commits to main of acme/api, after ccccccc.")).toBeTruthy();
  expect(
    screen.getByText("main is the repository's default branch: these commits land there directly, with no pull request to review them first."),
  ).toBeTruthy();
  rerender(<QuestionForm question={{ payload, about, publish: { gone: true } }} onAnswer={onAnswer} />);
  expect(screen.getByRole("alert").textContent).toContain("This push isn't staged any more");
  expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
});

test("a publish_branch Approval that replaces a branch says what it replaces, and whether its changes are the same or which files differ", () => {
  const input = { repository: "acme/api", branch: "dispand/hello", staged: "push_02" };
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__github_publish_branch", input, canAlwaysAllow: false };
  const about = { tool: "GitHub", action: "publish_branch", description: "Pushes a staged branch." };
  const card = (differs: string[]) => ({
    repository: "acme/api",
    branch: "dispand/hello",
    oldSha: "c".repeat(40),
    newSha: "d".repeat(40),
    checkedAt: null,
    summary: {
      commits: [{ sha: "d".repeat(40), subject: "Say hello", author: "Agent" }],
      commitCount: 1,
      files: [{ path: "README.md", added: 1, removed: 1, status: "M" as const }],
      fileCount: 1,
      flags: [],
      replaces: { sha: "c".repeat(40), commits: 2, onto: "main", differs },
    },
    pullRequest: null,
  });
  const { rerender } = render(<QuestionForm question={{ payload, about, publish: card([]) }} onAnswer={vi.fn()} />);
  expect(
    screen.getByText("Replaces dispand/hello of acme/api (ccccccc, 2 commits past main). The replaced commits won't be on any branch any more."),
  ).toBeTruthy();
  expect(
    screen.getByText("Same result as ccccccc, on a newer main: the commits and files below count from main, and what to look at twice reads every new commit."),
  ).toBeTruthy();
  rerender(<QuestionForm question={{ payload, about, publish: card(["README.md"]) }} onAnswer={vi.fn()} />);
  expect(screen.getByRole("note").textContent).toBe(
    "The changes differ from ccccccc in 1 file: read it again. The commits and files below count from main.README.md",
  );
});

test("a publish_branch Approval of a stack shows each branch in its own section, bottom first, landing together", () => {
  const input = { repository: "acme/api", stack: [] };
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__github_publish_branch", input, canAlwaysAllow: false };
  const about = { tool: "GitHub", action: "publish_branch", description: "Pushes a staged branch." };
  const layer = (branch: string, base: string) => ({
    repository: "acme/api",
    branch,
    oldSha: null,
    newSha: "d".repeat(40),
    checkedAt: null,
    summary: { commits: [], commitCount: 1, files: [], fileCount: 0, flags: [] },
    pullRequest: { base, title: `Open ${branch}`, body: "", draft: false },
  });
  render(<QuestionForm question={{ payload, about, publish: { stack: [layer("dispand/a", "main"), layer("dispand/b", "dispand/a")] } }} onAnswer={vi.fn()} />);
  expect(screen.getByText("Publishes 2 branches of acme/api together, bottom first: all of them land, or none does.")).toBeTruthy();
  const sections = screen.getAllByRole("region");
  expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual(["What this push lands on dispand/a", "What this push lands on dispand/b"]);
  expect(sections[1]!.textContent).toContain("Open dispand/b");
  // The upper branch's commits count from the host's tips, so the commits of those it builds on are in them too: the card says so.
  expect(sections[1]!.textContent).toContain("if it builds on the branches below it, their commits are counted here too");
  expect(sections[0]!.textContent).not.toContain("branches below it");
});

test("a card with the server's summary leaves out the action's description and folds the exact call, open again for a value it doesn't show", async () => {
  const head = "9f8e7d6".padEnd(40, "0");
  const input = { repository: "acme/api", pull_request: 7, head, base: "main" };
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__github_queue_merge", input, canAlwaysAllow: false };
  const about = { tool: "GitHub", action: "queue_merge", description: "Merges a pull request from a branch you published." };
  const merge = { repository: "acme/api", pullRequest: 7, head, base: "main", unread: "unreadable" as const };
  const { rerender } = render(<QuestionForm question={{ payload, about, merge }} onAnswer={vi.fn()} />);
  expect(screen.queryByText(about.description)).toBeNull();
  // The whole commit is on the card, so nothing of the call is only in the call.
  expect(screen.getByText(`Commit ${head}`)).toBeTruthy();
  expect(screen.queryByLabelText("Tool input")).toBeNull();
  await userEvent.click(screen.getByText("Show the exact call"));
  expect(screen.getByLabelText("Tool input").textContent).toContain(head);
  // Opened or not, a group of Approvals doesn't wait for it to be read: it adds no edge (`ApprovalGroup`).
  expect(screen.getByLabelText("Tool input").querySelector("[data-edge]")).toBeNull();
  // A value the summary doesn't show keeps the call in view.
  const extra = { ...payload, input: { ...input, note: "and delete the branch" } };
  rerender(<QuestionForm question={{ payload: extra, about, merge }} onAnswer={vi.fn()} />);
  expect(screen.queryByText("Show the exact call")).toBeNull();
  expect(screen.getByLabelText("Tool input").textContent).toContain("delete the branch");
  // Without a summary of its own, a card stays as it was.
  rerender(<QuestionForm question={{ payload, about }} onAnswer={vi.fn()} />);
  expect(screen.getByText(about.description)).toBeTruthy();
  expect(screen.getByLabelText("Tool input")).toBeTruthy();
});

test("a queue_merge Approval names the pull request, its head and base, how it merges and each condition; no checks never reads as passed", () => {
  const head = "9f8e7d6".padEnd(40, "0");
  const input = { repository: "acme/api", pull_request: 7, head, base: "main" };
  const payload: QuestionPayload = { kind: "permission", toolName: "mcp__job_tools__github_queue_merge", input, canAlwaysAllow: false };
  const about = { tool: "GitHub", action: "queue_merge", description: "Merges a pull request." };
  const read = (checks: { passed: number; failed: number; pending: number }, ok = true) => ({
    ...input,
    pullRequest: 7,
    title: "Fix the login",
    url: "https://github.com/acme/api/pull/7",
    branch: "dispand/fix",
    author: "sam" as string | null,
    fork: false,
    way: "queue" as const,
    checks,
    unresolved: 0,
    conditions: [
      { key: "open" as const, ok: true },
      { key: "head" as const, ok },
      { key: "checks" as const, ok: true },
    ],
  });
  const { rerender } = render(<QuestionForm question={{ payload, about, merge: read({ passed: 0, failed: 0, pending: 0 }) }} onAnswer={vi.fn()} />);
  const card = screen.getByRole("region", { name: "What this merge does" });
  expect(card.textContent).toContain("Merges #7 of acme/api into main, at 9f8e7d6 only");
  expect(card.textContent).toContain("Through main's merge queue");
  expect(card.textContent).toContain("No checks ran on this commit");
  expect(card.textContent).not.toContain("Checks passed");
  expect(screen.getByRole("link", { name: "Fix the login" }).getAttribute("href")).toBe("https://github.com/acme/api/pull/7");
  expect(screen.queryByText(/Check out of date/)).toBeNull();
  expect(card.textContent).toContain("Opened by sam");
  // Anyone may open one: from a fork, or by an account since deleted, the card says so.
  rerender(
    <QuestionForm question={{ payload, about, merge: { ...read({ passed: 0, failed: 0, pending: 0 }), author: null, fork: true } }} onAnswer={vi.fn()} />,
  );
  expect(screen.getByText("Opened by a deleted account, from a fork: its branch is in another repository")).toBeTruthy();
  // The Job's check passed on another commit than the branch is at now: said, with both.
  const outdated = { ...read({ passed: 0, failed: 0, pending: 0 }), outdated: { checked: "a1b2c3d".padEnd(40, "0"), now: "9f8e7d6".padEnd(40, "0") } };
  rerender(<QuestionForm question={{ payload, about, merge: outdated }} onAnswer={vi.fn()} />);
  expect(screen.getByText("Check out of date: it was for a1b2c3d, the branch is now at 9f8e7d6")).toBeTruthy();
  // Its branch moved since the call: the card says the call would be refused.
  rerender(<QuestionForm question={{ payload, about, merge: read({ passed: 3, failed: 0, pending: 0 }, false) }} onAnswer={vi.fn()} />);
  expect(screen.getByText(/3 passed, 0 failed, 0 not finished/)).toBeTruthy();
  expect(screen.getByText(/Its branch or base changed since the call/)).toBeTruthy();
  expect(screen.getByText(/the call would be refused/)).toBeTruthy();
  // A person's own account isn't read for whoever lists it.
  rerender(<QuestionForm question={{ payload, about, merge: { ...input, pullRequest: 7, unread: "private" } }} onAnswer={vi.fn()} />);
  expect(screen.getByText(/isn't read here/)).toBeTruthy();
  rerender(<QuestionForm question={{ payload, about, merge: { ...input, pullRequest: 7, unread: "unreadable" } }} onAnswer={vi.fn()} />);
  expect(screen.getByText(/GitHub couldn't be read/)).toBeTruthy();
  // Without a queue, threads and checks it can't read whole, and every condition met: no refusal said.
  const plain = {
    ...read({ passed: 0, failed: 0, pending: 0 }),
    way: "squash" as const,
    checks: null,
    unresolved: 2,
    conditions: [
      { key: "threads" as const, ok: true },
      { key: "checks" as const, ok: true },
    ],
  };
  rerender(<QuestionForm question={{ payload, about, merge: plain }} onAnswer={vi.fn()} />);
  expect(screen.getByText("Squash merge, as the repository allows.")).toBeTruthy();
  expect(screen.getByText(/2 unresolved review threads/)).toBeTruthy();
  expect(screen.getByText(/More checks than Dispand reads/)).toBeTruthy();
  expect(screen.queryByText(/the call would be refused/)).toBeNull();
  rerender(<QuestionForm question={{ payload, about, merge: { ...plain, way: null } }} onAnswer={vi.fn()} />);
  expect(screen.getByText("The repository allows no merge method.")).toBeTruthy();
});
