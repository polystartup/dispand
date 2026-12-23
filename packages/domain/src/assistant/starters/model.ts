import type { z } from "zod";
import type { SetupDraft } from "../../plugins/setup-draft.ts";

/**
 * A ready-made setup: a setup someone already made work, that Stem fits to the person's business
 * with a few questions, then proposes in one go (`setup_propose`). Its words for people are the web
 * app's (`readyMade.<id>` in the chat locales); these are Stem's, in English.
 */
export type Starter = {
  /** In the link that opens Stem on it (`/assistant?starter=<id>`): lowercase words and dashes. */
  id: string;
  title: string;
  /** What it does, in one sentence. */
  line: string;
  /** What must exist before it works, and what it does without it. */
  needs: string;
  /** What Stem asks first, in order, each with the default it offers: two or three. */
  questions: string[];
  /** How the answers change the draft before Stem proposes it. */
  fit: string;
  draft: z.input<typeof SetupDraft>;
};
