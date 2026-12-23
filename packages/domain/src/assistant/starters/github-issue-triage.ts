import type { Starter } from "./model.ts";

export const githubIssueTriage: Starter = {
  id: "github-issue-triage",
  title: "GitHub issue triage",
  line: "Each new issue in your repository gets labels suggested, a duplicate check and a first answer drafted, posted only once you approve.",
  needs: "GitHub, with a token that can read the repository and, to label and comment, write its issues.",
  questions: [
    "Which repository? (owner/name)",
    "Which labels should it prefer? (it reads the repository's labels at each run; name any you want left out)",
    "Should it answer the person who opened the issue, or only label it? (default: label and draft an answer)",
  ],
  fit: "Put the repository in the poll's arguments (owner and repo) and where the agent's instructions say [repository]. Where they say [labels], put the labels the person named, then \"and the repository's other labels (list them with list_label before choosing)\": the agent reads them at each run. You have no GitHub tool: don't promise to check the repository or read its labels yourself. If the answer is only label, remove the line that writes the answer, and make the last line: set Status to Handled.",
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
          "Choose at most three labels from [labels] and put them in Suggested labels, then add them to the issue (the tool asks the person itself: don't ask for approval yourself).",
          "Write a short, kind first answer: thank them, say what you understood, ask for what is missing, link the duplicate if any. Put it in Draft answer.",
          "Then post it as a comment (the tool asks the person itself: don't ask for approval yourself) and set Status to Handled.",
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
          // By creation, not update (list_issues' `since`): an old issue someone comments on isn't new.
          // shortcut: one page of the 100 newest, enough unless 100 issues open in a day; walk pages then.
          action: "search_issues",
          arguments: { owner: "OWNER", repo: "REPO", query: "is:issue is:open created:>={{lastPollDay}}", sort: "created", order: "desc", perPage: 100 },
          itemsPath: "items",
          idPath: "id",
          interval: 600,
        },
      },
    ],
  },
};
