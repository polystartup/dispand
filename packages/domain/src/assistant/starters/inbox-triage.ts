import type { Starter } from "./model.ts";

export const inboxTriage: Starter = {
  id: "inbox-triage",
  title: "Triage my inbox and draft replies",
  line: "Each new mail is sorted into To answer, To read or Ignore, and the ones to answer get a reply drafted in Gmail to check and send.",
  needs:
    "Gmail, connected once the setup is in (Gmail only for now; a Google Workspace account: a personal Gmail address needs Gmail on a runner, added by hand). Nothing is ever sent: replies stay drafts in Gmail.",
  questions: [
    "What kinds of mail matter most to you? (default: clients and suppliers)",
    "How should replies sound: friendly, formal or short? (default: friendly)",
    "Which mail should never get a draft? (default: newsletters, receipts and notifications)",
  ],
  fit: "Put the answers in the Inbox assistant's instructions, where they say [what matters], [tone] and [never draft].",
  draft: {
    business: "Inbox triage",
    tables: [
      {
        name: "Inbox triage",
        primitive: false,
        fields: [
          { name: "From", type: "text" },
          { name: "Received", type: "date" },
          {
            name: "Category",
            type: "single-select",
            choices: [
              { id: "answer", label: "To answer" },
              { id: "read", label: "To read" },
              { id: "ignore", label: "Ignore" },
            ],
          },
          { name: "Summary", type: "long-text" },
          { name: "Draft made", type: "checkbox" },
        ],
      },
    ],
    agents: [
      {
        name: "Inbox assistant",
        description: "Sorts new mail and drafts the replies to check.",
        harness: "cloud",
        bundles: ["data"],
        tables: ["Inbox triage"],
        tools: ["catalog:gmail"],
        systemPrompt: [
          "You sort the person's new mail and draft replies they check and send themselves.",
          "What matters most: [what matters]. Replies sound [tone].",
          "For each new thread: read it, add one row to Inbox triage (Name: the subject; From; Received; a two-line Summary) and set Category:",
          "To answer when someone expects a reply from the person; To read when it informs them; Ignore for the rest.",
          "For To answer, unless it is [never draft], write a reply as a Gmail draft in the same thread and tick Draft made.",
          "Never send a mail. Never draft for a thread you already have a row for.",
        ].join("\n"),
      },
    ],
    triggers: [
      {
        name: "New mail",
        agent: "Inbox assistant",
        instructions: "A new thread arrived: sort it, and draft a reply if it needs one.",
        config: {
          kind: "poll",
          catalog: "gmail",
          action: "search_threads",
          arguments: { query: "in:inbox after:{{lastPollEpoch}}", pageSize: 50 },
          itemsPath: "threads",
          idPath: "id",
          continuation: { path: "nextPageToken", argument: "pageToken" },
          interval: 300,
        },
      },
    ],
  },
};
