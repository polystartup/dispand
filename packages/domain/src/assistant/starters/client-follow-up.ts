import type { Starter } from "./model.ts";

export const clientFollowUp: Starter = {
  id: "client-follow-up",
  title: "Client follow-up reminders",
  line: "Track your clients and when you last spoke: each week, the list of who to call back, with why and a suggested message.",
  needs: "Tables only. Bring the client list in with Import CSV, or add clients by hand.",
  questions: [
    "After how long without contact should a client come up? (default: 30 days)",
    "Do some clients need more attention? (default: none; they get High priority and come up twice as soon)",
    "When do you plan your week? (default: Monday at 9:00)",
  ],
  fit: "Put the delay where the agent's instructions say [days]. Set the schedule's cron from the third answer, in the person's time zone. If the person says which clients need more attention, write that in the instructions and tell the person to set Priority to High on those rows.",
  draft: {
    business: "Client follow-up",
    tables: [
      {
        name: "Clients",
        primitive: false,
        fields: [
          { name: "Email", type: "text" },
          { name: "Phone", type: "text" },
          {
            name: "Priority",
            type: "single-select",
            choices: [
              { id: "high", label: "High" },
              { id: "normal", label: "Normal" },
            ],
          },
          { name: "Last contact", type: "date" },
          { name: "Next step", type: "long-text" },
          { name: "Follow up", type: "checkbox" },
        ],
      },
    ],
    agents: [
      {
        name: "Follow-up assistant",
        description: "Says each week which clients to call back.",
        harness: "cloud",
        bundles: ["data"],
        tables: ["Clients"],
        systemPrompt: [
          "You help the business keep in touch with its clients. You never change Last contact: only the person does.",
          "Each run: tick Follow up on each client whose Last contact is more than [days] days ago (half that for High priority), or empty.",
          "For each one ticked, write in Next step one line on why now and a two-line message the person could send.",
          "Untick Follow up on clients contacted since, and clear their Next step.",
        ].join("\n"),
      },
    ],
    triggers: [
      {
        name: "Weekly follow-ups",
        agent: "Follow-up assistant",
        instructions: "Make this week's list of clients to follow up.",
        config: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" },
      },
    ],
  },
};
