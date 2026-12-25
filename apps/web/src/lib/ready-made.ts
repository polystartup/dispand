import { STARTERS } from "@dispand/domain/assistant/starters";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { NEW_CONVERSATION, useChatSessions } from "./chat-sessions-context.ts";

/** The ready-made setups Stem offers, each with the words that start one: its title, and its id for Stem's `starters_get`. */
export const readyMade = (t: TFunction<"chat">) =>
  STARTERS.map(({ id }) => {
    const title = t(`readyMade.${id}` as "readyMade.inbox-triage");
    return { id, title, prompt: t("readyMadePrompt", { title, id }) };
  });

type Search = { run?: string; agent?: string; trigger?: string };

/**
 * A ready-made setup's link, `/assistant?starter=<id>`: taken once, then out of the address, so a reload or Back doesn't
 * fill it again. The words wait for Stem's next new conversation, so they outlast the key form that makes Stem; an
 * unknown id does nothing.
 */
export function useReadyMadeLink(starter: string | undefined, { run, agent, trigger }: Search) {
  const sessions = useChatSessions();
  const navigate = useNavigate();
  const { t } = useTranslation("chat");
  useEffect(() => {
    if (!starter) return;
    const setup = readyMade(t).find((s) => s.id === starter);
    if (setup) sessions.newAssistantConversation(undefined, setup.prompt);
    void navigate({ to: "/assistant", search: setup ? { run: NEW_CONVERSATION } : { run, agent, trigger }, replace: true });
  }, [starter, sessions, t, navigate, run, agent, trigger]);
}
