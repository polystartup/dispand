import { useContext, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { ChatSessionsContext, NEW_CONVERSATION } from "../../lib/chat-sessions-context.ts";

type Access = { canAddContext: boolean; takesContext: boolean; onSubscription: boolean; startedBy: string | null };

/**
 * What a person may add to a Job (`runs.addContext`): its own person writes to it while it runs or waits, and its agent reads
 * that at its next turn; anyone else reads why they can't, in words true of this Job. A finished Job offers a new conversation
 * with its agent about it, which starts nothing until they send.
 */
export function RunContext({ runId, name, continueIn, access }: Readonly<{ runId: string; name: string; continueIn: string | null; access: Access }>) {
  const { t } = useTranslation("runs");
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const add = useMutation({ ...orpc.runs.addContext.mutationOptions(), onSuccess: () => (setText(""), setSent(true)) });
  // The app's conversations, where a new one opens (`_app.tsx` holds them).
  const sessions = useContext(ChatSessionsContext);
  const navigate = useNavigate();
  if (access.canAddContext)
    return (
      <form
        className="mt-3 max-w-2xl"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) add.mutate({ runId, text });
        }}
      >
        <label htmlFor="run-context" className="mb-1 block text-[14px] font-medium">
          {t("context.label")}
        </label>
        <Textarea
          id="run-context"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setSent(false);
          }}
          rows={2}
          aria-describedby="run-context-hint"
          disabled={add.isPending}
        />
        <p id="run-context-hint" className="mt-1 text-[13px] text-muted">
          {t("context.hint")}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={add.isPending || !text.trim()}>
            {t("context.send")}
          </Button>
          <span role="status" className="text-[13px] text-muted">
            {sent && t("context.sent")}
          </span>
        </div>
        {add.isError && (
          <p role="alert" className="mt-2 text-[13px] text-danger">
            {add.error.message || t("context.failed")}
          </p>
        )}
      </form>
    );
  if (access.takesContext)
    return (
      <p role="status" className="mt-3 text-[14px] text-muted">
        {t(access.onSubscription ? "context.theirsSubscription" : "context.theirs", { name: access.startedBy ?? t("context.itsPerson") })}
      </p>
    );
  if (continueIn && sessions)
    return (
      <Button
        variant="outline"
        className="mt-3"
        onClick={() => {
          sessions.newAssistantConversation(continueIn, t("context.continueDraft", { name, link: `${location.origin}/settings/workflows/runs/${runId}` }));
          void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION, agent: continueIn } });
        }}
      >
        {t("context.continue")}
      </Button>
    );
  return null;
}
