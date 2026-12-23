import { STARTERS } from "@dispand/domain/assistant/starters";
import type { TFunction } from "i18next";

/** The ready-made setups Stem offers, each with the words that start one: its title, and its id for Stem's `starters_get`. */
export const readyMade = (t: TFunction<"chat">) =>
  STARTERS.map(({ id }) => {
    const title = t(`readyMade.${id}` as "readyMade.inbox-triage");
    return { id, title, prompt: t("readyMadePrompt", { title, id }) };
  });
