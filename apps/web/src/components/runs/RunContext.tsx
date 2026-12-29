import { useContext, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";
import { ChatSessionsContext, NEW_CONVERSATION } from "../../lib/chat-sessions-context.ts";

/** What a conversation's message holds at most (`runs.sendChat`'s `ChatText`): a draft past it couldn't be sent. */
const MAX_DRAFT = 100_000;

/** The Job's link, then as many of the unread messages, in order, as fit in one message; those left are listed on the page to copy. */
function draftOf(link: string, unread: string[]): { draft: string; left: number } {
  let draft = unread.length ? link.trimEnd() : link;
  let left = 0;
  for (const text of unread)
    if (draft.length + 2 + text.length <= MAX_DRAFT) draft += `\n\n${text}`;
    else left++;
  return { draft, left };
}

type Access = { canAddContext: boolean; takesContext: boolean; onSubscription: boolean; unreadContext: string[]; startedBy: string | null };

/**
 * What a person may add to a Job (`runs.addContext`): its own person writes to it while it runs or waits, and its agent reads
 * that at its next turn; anyone else reads why they can't, in words true of this Job. A finished Job offers a new conversation
 * with its agent about it, which starts nothing until they send; what it never passed to its agent of theirs is marked so, and
 * put in that conversation's draft.
 */
export function RunContext({ runId, continueIn, access }: Readonly<{ runId: string; continueIn: string | null; access: Access }>) {
  const { t } = useTranslation("runs");
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const add = useMutation({ ...orpc.runs.addContext.mutationOptions(), onSuccess: () => (setText(""), setSent(true)) });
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
  return <Finished runId={runId} continueIn={continueIn} unread={access.unreadContext} />;
}

/** A finished Job: the reader's messages it never passed to its agent, then a new conversation that carries them. */
function Finished({ runId, continueIn, unread }: Readonly<{ runId: string; continueIn: string | null; unread: string[] }>) {
  const { t } = useTranslation("runs");
  // The app's conversations, where a new one opens (`_app.tsx` holds them).
  const sessions = useContext(ChatSessionsContext);
  const navigate = useNavigate();
  // Stem's own chat is the default one: no agent named, as `AssistantChat` opens it.
  const stem = useQuery(orpc.agents.assistant.queryOptions());
  const stemId = stem.data?.agentId;
  const target = continueIn === stemId ? undefined : (continueIn ?? undefined);
  const { draft, left } = draftOf(t("context.continueDraft", { link: `${location.origin}/settings/workflows/runs/${runId}` }), unread);
  return (
    <>
      {unread.length > 0 && (
        <section aria-labelledby="run-context-unread" className="mt-3 max-w-2xl">
          <h3 id="run-context-unread" className="text-[14px] font-medium">
            {t("context.unread", { count: unread.length })}
          </h3>
          <ul className="mt-1 space-y-1">
            {unread.map((text, i) => (
              <li key={i} className="rounded-md border border-border px-3 py-2 text-[14px] whitespace-pre-wrap">
                {text}
              </li>
            ))}
          </ul>
        </section>
      )}
      {continueIn && sessions && (
        <Button
          variant="outline"
          className="mt-3"
          // Whose chat takes the draft is known once Stem's identity is.
          disabled={stem.isPending}
          onClick={() => {
            sessions.newAssistantConversation(target, draft);
            void navigate({ to: "/assistant", search: { run: NEW_CONVERSATION, ...(target ? { agent: target } : {}) } });
          }}
        >
          {t("context.continue")}
        </Button>
      )}
      {continueIn && sessions && left > 0 && <p className="mt-1 text-[13px] text-muted">{t("context.notFit", { count: left })}</p>}
    </>
  );
}
