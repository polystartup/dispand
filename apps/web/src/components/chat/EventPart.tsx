import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SessionEnded, SetupEvent } from "@dispand/domain/messages/record-result.ts";
import { useTranslation } from "react-i18next";

// A step of the conversation's setup its person just did, which woke the agent (`Engine.wakeChat`):
// one line of Dispand's, never shown as the person's words. Or its idle session's end, as the workspace got ready to move.

export const EventPart: ToolCallMessagePartComponent<Record<string, never>, SetupEvent | SessionEnded> = ({ result }) => {
  const { t } = useTranslation("chat");
  if (!result) return null;
  return <p className="text-center text-[13px] text-muted">{t(`event.${result.event}`, { tool: result.name })}</p>;
};
