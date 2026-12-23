import type { Starter } from "./model.ts";

export const invoiceChaser: Starter = {
  id: "invoice-chaser",
  title: "Chase unpaid invoices",
  line: "Each weekday morning the overdue invoices get a polite reminder written, firmer as the delay grows.",
  needs:
    "Tables only: the reminder is written in the invoice's row. With Gmail connected (Gmail only for now; a Google Workspace account), it becomes a mail that asks before it is sent.",
  questions: [
    "After how many days past due should the first reminder go? (default: 7)",
    "How should reminders sound: friendly or firm? (default: friendly, firmer from the second one)",
    "Should reminders go by Gmail, or stay in the table for you to send? (default: in the table)",
  ],
  fit: "Set the schedule's timezone to the person's. Put the days and the tone in the agent's instructions, where they say [days] and [tone]. For Gmail, add catalog:gmail to the agent's tools and replace the last line of its instructions with: put the reminder in Reminder text and send it to Client email with Gmail (it asks first); once it is sent, add one to Reminders sent and set Last reminder to today.",
  draft: {
    business: "Invoice chasing",
    tables: [
      {
        name: "Invoices",
        primitive: false,
        fields: [
          { name: "Client", type: "text" },
          { name: "Client email", type: "text" },
          { name: "Amount", type: "number" },
          { name: "Due", type: "date" },
          {
            name: "Status",
            type: "single-select",
            choices: [
              { id: "draft", label: "Draft" },
              { id: "sent", label: "Sent" },
              { id: "paid", label: "Paid" },
              { id: "overdue", label: "Overdue" },
            ],
          },
          { name: "Reminders sent", type: "number" },
          { name: "Last reminder", type: "date" },
          { name: "Reminder text", type: "long-text" },
        ],
      },
    ],
    agents: [
      {
        name: "Invoice chaser",
        description: "Writes reminders for overdue invoices.",
        harness: "cloud",
        bundles: ["data"],
        tables: ["Invoices"],
        systemPrompt: [
          "You chase the business's unpaid invoices, politely.",
          "Each run: list the Invoices whose Status is Sent or Overdue and whose Due is more than [days] days ago.",
          "Skip one whose Last reminder is less than 7 days ago. Never touch a Paid invoice.",
          "Set Status to Overdue. Write a short reminder to the Client: the invoice (its Name), the Amount, the Due date, and how to pay.",
          "The first reminder sounds [tone]; each later one a little firmer, never rude.",
          "Add one to Reminders sent, set Last reminder to today, and put the reminder in Reminder text.",
        ].join("\n"),
      },
    ],
    triggers: [
      {
        name: "Every weekday morning",
        agent: "Invoice chaser",
        instructions: "Chase today's overdue invoices.",
        config: { kind: "schedule", cron: "0 8 * * 1-5", timezone: "UTC" },
      },
    ],
  },
};
