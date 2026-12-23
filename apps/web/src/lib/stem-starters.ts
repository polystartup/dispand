import { STARTERS } from "@dispand/domain/assistant/starters";
import type { TFunction } from "i18next";

/** The words that start a conversation with Stem on a ready-made setup: its title, and its id for Stem's `starters_get`. */
const readyMadePrompt = (t: TFunction<"chat">, id: string) => t("readyMadePrompt", { title: t(`readyMade.${id}` as "readyMade.inbox-triage"), id });

/** What Stem offers to start with, in an empty conversation: two open asks, then the ready-made setups. Each fills the message box, never sends. */
export const stemStarters = (t: TFunction<"chat">) => [
  { title: t("starterAgent"), prompt: t("starterAgentPrompt") },
  { title: t("starterReview"), prompt: t("starterReviewPrompt") },
  ...STARTERS.map((s) => ({ title: t(`readyMade.${s.id}` as "readyMade.inbox-triage"), prompt: readyMadePrompt(t, s.id) })),
];
