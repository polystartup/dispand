import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { conversationTarget } from "../../lib/conversation-link.ts";
import { useFormat } from "../../lib/format.ts";
import type { InboxEntry } from "./InboxItem.tsx";

/**
 * A review request of an agent's mail draft: answered from the draft, never with the generic form. It names the draft and
 * opens the conversation (or the trigger's Job page) with the draft open beneath its card, where the decision is taken.
 */
export function DraftReviewItem({ item }: { item: InboxEntry }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const runId = item.run.id;
  const drafts = useQuery({ ...orpc.deliverables.ofRun.queryOptions({ input: { runId: runId ?? "" } }), enabled: !!runId, retry: false });
  const conversations = useQuery({ ...orpc.runs.conversations.queryOptions({ input: { runId: runId ?? "" } }), enabled: !!runId, retry: false });
  const draft = drafts.data?.find((d) => d.review?.questionId === item.id);
  const conversation = conversations.data?.find((c) => c.id === runId);
  const agent = (item.workflow ?? item.agent)?.name ?? t("theAgent");
  return (
    <div className="flex flex-col gap-3">
      <p className="break-words text-[16px] font-medium">{t("inboxTitle", { subject: draft?.subject?.trim() || t("noSubject") })}</p>
      <p className="text-[13px] text-muted">{t("inboxFrom", { agent, time: format.time(item.createdAt) })}</p>
      <div>
        {draft && runId && (
          <Button asChild>
            {conversation ? (
              <Link {...conversationTarget(conversation)} search={{ ...conversationTarget(conversation).search, draft: draft.id }}>
                {t("openDraft")}
              </Link>
            ) : (
              <Link to="/settings/workflows/runs/$runId" params={{ runId }} search={{ draft: draft.id }}>
                {t("openDraft")}
              </Link>
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
