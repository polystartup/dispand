import { Check, Loader2 } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { refusal } from "../../lib/refusal.ts";
import { Button } from "./button.tsx";

/** What a save says of itself: the parts of a TanStack Query mutation that `SaveButton` reads. */
type Save = { isPending: boolean; isSuccess: boolean; error: unknown; submittedAt: number };

/** How long "Saved" stays, so it doesn't outlive the edits that follow. */
const SAVED_MS = 5000;

const idle: Save = { isPending: false, isSuccess: false, error: null, submittedAt: 0 };

/** The latest attempt of one save, or of several that share a button (create or update). */
const latest = (mutations: Save[]) => mutations.reduce((a, b) => (b.submittedAt > a.submittedAt ? b : a), idle);

/** The attempts a control reports on, as a list. */
const attempts = (mutation: Save | Save[] = []) => [mutation].flat();

type Status = { mutation?: Save | Save[]; pending?: boolean; errorText?: string };

/**
 * What a save is doing, as a live region: "Saving…", then "Saved" for a few seconds or why it was
 * refused (`errorText`: the words when the server's refusal isn't written for a person). `mutation` is
 * the TanStack Query mutation, or all that share the control; `pending` adds a save the form runs itself.
 * Its own for a control that isn't a button (a checkbox that saves as it is clicked).
 */
export function SaveStatus({ mutation, pending: busy, errorText }: Readonly<Status>) {
  const { t } = useTranslation();
  const mutations = attempts(mutation);
  const pending = busy || mutations.some((m) => m.isPending);
  const { isSuccess, error, submittedAt } = latest(mutations);
  // The attempt whose "Saved" has timed out: a new attempt has another time.
  const [expired, setExpired] = useState(0);
  const saved = isSuccess && expired !== submittedAt;
  useEffect(() => {
    if (!isSuccess) return;
    const timer = setTimeout(() => setExpired(submittedAt), SAVED_MS);
    return () => clearTimeout(timer);
  }, [isSuccess, submittedAt]);
  const status = useRef<HTMLSpanElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  // A long form saved from its first field leaves the control, and so the outcome, out of view.
  const outcome = !pending && (saved || Boolean(error));
  useEffect(() => {
    if (!outcome) return;
    (alert.current ?? status.current)?.scrollIntoView?.({ block: "nearest" });
    // The button lost the focus as it was disabled: a refusal takes it, so a keyboard user reads why.
    alert.current?.focus({ preventScroll: true });
  }, [outcome, submittedAt]);
  return (
    <>
      <span ref={status} aria-live="polite" className="inline-flex items-center gap-1.5 text-[13px] text-muted">
        {pending && t("actions.saving")}
        {!pending && saved && (
          <>
            <Check data-draw className="size-4 text-success" aria-hidden />
            {t("actions.saved")}
          </>
        )}
      </span>
      {error && !pending && (
        <p ref={alert} tabIndex={-1} role="alert" className="basis-full text-[13px] text-danger">
          {refusal(error, errorText ?? t("errors.generic"))}
        </p>
      )}
    </>
  );
}

/**
 * A form's save button, with what its save is doing: disabled and spinning while it runs, with its
 * `SaveStatus` beside it. The form's own save button everywhere, so none stays silent. A form that
 * closes or leaves on success only ever shows the failure. A form that keeps its own outcome (not a
 * mutation) passes `pending` alone: the button spins, and the form says the rest.
 */
export function SaveButton({
  mutation,
  pending: busy,
  errorText,
  type = "submit",
  disabled,
  children,
  ...props
}: Readonly<ComponentProps<typeof Button> & Status>) {
  const pending = busy || attempts(mutation).some((m) => m.isPending);
  return (
    // One item for any row it sits in: the failure goes under the button instead of squeezing its neighbours.
    <div className="inline-flex max-w-full flex-wrap items-center gap-2">
      <Button type={type} aria-busy={pending} disabled={disabled || pending} {...props}>
        {pending && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
        {children}
      </Button>
      <SaveStatus mutation={mutation} pending={busy} errorText={errorText} />
    </div>
  );
}
