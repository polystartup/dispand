import type { Starter } from "./model.ts";

export const githubIssueTriage: Starter = {
  id: "github-issue-triage",
  title: "GitHub issue triage",
  line: "Each new issue in your repository gets labels suggested, a duplicate check and a first answer drafted, posted only once you approve.",
  needs: "GitHub, with a token that can read the repository and, to label and comment, write its issues.",
  questions: [
    "Which repository? (owner/name)",
    "Which labels do you use? (read from the repository once GitHub is connected; confirm them)",
    "Should it answer the person who opened the issue, or only label it? (default: label and draft an answer)",
  ],
  fit: "Put the repository in the poll's arguments (owner and repo) and where the agent's instructions say [repository]; the labels where they say [labels]. If the answer is only label, remove the line that writes the answer, and make the last line: set Status to Handled.",
  draft: {
    business: "Issue triage",
    tables: [
      {
        name: "Issues",
        primitive: false,
        fields: [
          { name: "Number", type: "number" },
          { name: "Link", type: "url" },
          { name: "Suggested labels", type: "text" },
          { name: "Possible duplicate", type: "url" },
          { name: "Draft answer", type: "long-text" },
          {
            name: "Status",
            type: "single-select",
            choices: [
              { id: "new", label: "New" },
              { id: "handled", label: "Handled" },
            ],
          },
        ],
      },
    ],
    agents: [
      {
        name: "Issue triager",
        description: "Labels new issues, finds duplicates and drafts a first answer.",
        harness: "cloud",
        bundles: ["data"],
        tables: ["Issues"],
        tools: ["catalog:github"],
        systemPrompt: [
          "You triage new issues of [repository].",
          "For each new issue: add a row to Issues (Name: its title; Number; Link; Status: New).",
          "Search the repository's open and closed issues for one about the same thing; put the best match's link in Possible duplicate.",
          "Choose at most three labels from [labels] and put them in Suggested labels, then add them to the issue (it asks first).",
          "Write a short, kind first answer: thank them, say what you understood, ask for what is missing, link the duplicate if any. Put it in Draft answer.",
          "Then post it as a comment (it asks first) and set Status to Handled.",
        ].join("\n"),
      },
    ],
    triggers: [
      {
        name: "New issue",
        agent: "Issue triager",
        instructions: "A new issue was opened: triage it.",
        config: {
          kind: "poll",
          catalog: "github",
          action: "list_issues",
          arguments: { owner: "OWNER", repo: "REPO", state: "OPEN", since: "{{lastPoll}}" },
          itemsPath: "issues",
          idPath: "id",
          interval: 600,
        },
      },
    ],
  },
};
