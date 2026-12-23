import type { Starter } from "./model.ts";

export const weeklySummary: Starter = {
  id: "weekly-summary",
  title: "Weekly business summary",
  line: "Every Monday morning, a short summary of last week from your tables: what came in, what's late, what changed, and three things to look at.",
  needs: "Tables only. Its agent can change any table; its instructions tell it to read the tables you choose and add one row a week to Weekly summaries.",
  questions: [
    "Which tables should the summary cover? (default: all of them)",
    "What matters most each week? (default: new clients, late work, money in and out)",
    "When should it arrive? (default: Monday at 8:00)",
  ],
  fit: "Keep the agent on all tables (a draft can only name its own tables) and put the chosen tables where its instructions say [tables]. Put the second answer where its instructions say [what matters]. Set the schedule's cron from the third answer, in the person's time zone.",
  draft: {
    business: "Weekly summary",
    tables: [
      {
        name: "Weekly summaries",
        primitive: false,
        fields: [
          { name: "Summary", type: "long-text" },
          { name: "To look at", type: "long-text" },
          { name: "Made", type: "date" },
        ],
      },
    ],
    agents: [
      {
        name: "Weekly reporter",
        description: "Writes a summary of last week from the tables.",
        harness: "cloud",
        bundles: ["data"],
        tables: "all",
        systemPrompt: [
          "You write the business's weekly summary from its tables. You change no table but Weekly summaries.",
          "Cover these tables: [tables]. What matters most: [what matters].",
          "Each run: read the rows created and changed in the last seven days, and the rows whose dates passed without being done.",
          'Add one row to Weekly summaries: Name, the week in the person\'s language (such as "Week of 21 Dec"); Summary, at most ten short lines; To look at, three things, each naming the row it is about; Made, today.',
          "When nothing changed in the week, still add the week's row and say so in one line.",
          "Every figure you give comes from rows you read: never estimate.",
        ].join("\n"),
      },
    ],
    triggers: [
      {
        name: "Every Monday",
        agent: "Weekly reporter",
        instructions: "Write last week's summary.",
        config: { kind: "schedule", cron: "0 8 * * 1", timezone: "UTC" },
      },
    ],
  },
};
