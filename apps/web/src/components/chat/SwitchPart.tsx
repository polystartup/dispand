import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { SwitchRef, SwitchSide } from "@dispand/domain/messages/record-result.ts";
import { useTranslation } from "react-i18next";
import { ChatLine } from "./ChatMoved.tsx";

/** Each side by its model; by its harness too when the switch goes from one harness to another (two harnesses may share a model). */
export const switchLabels = ({ from, to }: SwitchRef): [string, string] => {
  const named = from.harness !== to.harness || from.model === to.model;
  const label = (side: SwitchSide) => (side.model ? (named ? `${side.harness} · ${side.model}` : side.model) : side.harness);
  return [label(from), label(to)];
};

// Where the conversation's person picked another harness or model (`Chats.switchLine`): one line of Dispand's, in its place.
export const SwitchPart: ToolCallMessagePartComponent<Record<string, never>, SwitchRef> = ({ result }) => {
  const { t } = useTranslation("chat");
  if (!result) return null;
  const [from, to] = switchLabels(result);
  return <ChatLine>{t("switched", { from, to })}</ChatLine>;
};
