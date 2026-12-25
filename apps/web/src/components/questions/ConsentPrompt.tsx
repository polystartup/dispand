import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { orpc } from "../../lib/api.ts";
import { refreshRun } from "../../lib/run-watch.ts";

type Consenting = { id: string; runId: string | null; consent?: "awaiting" | "given" | "ended"; recovery?: boolean; yoursToConsent?: boolean };

/**
 * Another person's answer to a personal action: its subscriber continues it with one action of their
 * own (`questions.consent`), without answering again; anyone else sees it wait; a paused action's answer
 * waits for its recovery; once the Job ended without it, everyone reads that. Nothing for any other question.
 */
export function ConsentPrompt({ question: askedQuestion, onContinued }: { question: Consenting; onContinued?: () => void }) {
  // Shown with its hidden characters written out (`visibleText`).
  const question = visibleDeep(askedQuestion);
  const { t } = useTranslation("questions");
  if (question.recovery)
    return (
      <p role="status" className="text-[13px] text-muted">
        {t("consent.recovery")}
      </p>
    );
  if (question.yoursToConsent) return <Continue question={question} onContinued={onContinued} />;
  if (question.consent === "ended")
    return (
      <p role="status" className="text-[13px] text-muted">
        {t("consent.ended")}
      </p>
    );
  return question.consent === "awaiting" ? (
    <p role="status" className="text-[13px] text-muted">
      {t("consent.waiting")}
    </p>
  ) : null;
}

/** Its own component, so only the subscriber's prompt needs the query client. */
function Continue({ question, onContinued }: { question: Consenting; onContinued?: () => void }) {
  const { t } = useTranslation("questions");
  const queryClient = useQueryClient();
  const consent = useMutation(
    orpc.questions.consent.mutationOptions({
      // A success reads the questions in `lib/query-client.ts`.
      onSuccess: () => onContinued?.(),
      onError: () => void queryClient.invalidateQueries({ queryKey: orpc.questions.key() }),
      onSettled: () => void (question.runId && refreshRun(question.runId).catch(() => undefined)),
    }),
  );
  return (
    <div role="status" className="space-y-2 text-[14px]">
      <p>{t("consent.prompt")}</p>
      <Button type="button" disabled={consent.isPending} onClick={() => consent.mutate({ questionId: question.id })}>
        {t("consent.button")}
      </Button>
      {consent.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {t("consent.failed")}
        </p>
      )}
    </div>
  );
}
