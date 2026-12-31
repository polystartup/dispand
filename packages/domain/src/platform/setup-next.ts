import type { AskedStep, Readiness, SetupStep } from "./readiness.ts";

// The one rule of whether a setup waits for its person, and for what: the bar above the message box, the Inbox's entry and
// the count on its bell all ask it. No server import: the web app bundles it.

/** A step Dispand checks itself: not an item its agent must propose again. */
export type DetectedStep = Exclude<SetupStep, { tool: string }>;
export type NextStep = { detected: DetectedStep } | { asked: AskedStep };

/**
 * The first required step the setup's person can do now, null when none is left to them. `manages`: whether they manage the
 * workspace, as everything detected but a sign-in or a person's own mailbox (`own`) is a manager's. A runner comes last: they may have chosen to connect it later.
 */
export function nextStep({ steps, asked }: Pick<Readiness, "steps" | "asked">, manages: boolean): NextStep | null {
  const theirs = steps.filter((s): s is DetectedStep => !("tool" in s) && (manages || s.kind === "tool-sign-in" || ("own" in s && s.own === true)));
  // A manager's step sent waits on that manager, not on its person.
  const open = asked.find((s) => s.required && s.state === "open" && !s.manager?.sentTo);
  const detected = theirs.find((s) => s.kind !== "runner") ?? (open ? undefined : theirs[0]);
  return detected ? { detected } : open ? { asked: open } : null;
}
