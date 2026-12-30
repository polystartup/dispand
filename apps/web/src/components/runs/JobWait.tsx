import { useMutation } from "@tanstack/react-query";
import { Hourglass } from "lucide-react";
import { type SubmitEvent, useEffect, useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import type { RunSnapshot } from "../../lib/run-state.ts";

type Step = RunSnapshot["steps"][number];
type Wait = NonNullable<Step["wait"]>;

const DAY_MS = 24 * 60 * 60 * 1000;
/** The furthest deadline a person may pick: 90 days after the wait began, as the server checks (`Engine.moveDeadline`). */
const MAX_WAIT_DAYS = 90;
/** A deadline as the reader reads it: "Mon 4 Jan, 09:00", in their time zone. */
const DEADLINE: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" };

/** A `datetime-local` field's value for `date`, in the reader's time zone. */
const localValue = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/**
 * A Job's step waiting (`jobs_wait`), on its page and as a chat's card: what it waits for and until when, and, for whoever may
 * continue its wait (`canAct`), Go on now (no confirmation: it spends a turn, nothing else) and Change deadline. Once the wait is over,
 * that it queues for a place; a polite live region says when it ends, and the focus goes to the line when the buttons go.
 */
export function JobWait({
  runId,
  step,
  canAct,
  chat = false,
  goesOn,
}: {
  runId: string;
  step: Step | undefined;
  canAct: boolean;
  chat?: boolean;
  /** A workflow's wait step with an Else: the path Go on now takes, said under it. */
  goesOn?: "then" | "else" | undefined;
}) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const line = useRef<HTMLDivElement>(null);
  // What was said, and the reader ended, of each wait by its id: a slow answer about one never labels the next. `keep`: it
  // still holds once the wait is gone (what became of it), unlike a failure to retry.
  const [said, setSaid] = useState<{ waitId: string; text: string; alert: boolean; keep: boolean }>();
  const [announced, setAnnounced] = useState("");
  const endedBy = useRef<string | undefined>(undefined);
  // The wait the reader's Go on now is asked for, until its answer: its end is then theirs to tell.
  const pending = useRef<string | undefined>(undefined);
  const focusLine = useRef(false);
  const seen = useRef<Wait | undefined>(undefined);
  const wait = step?.wait;
  // The last wait shown, once it has gone too.
  const [lastId, setLastId] = useState(wait?.id);
  if (wait && wait.id !== lastId) setLastId(wait.id);
  const saying = said && (wait ? said.waitId === wait.id : said.waitId === lastId && said.keep) ? said : undefined;
  // Told once as the wait ends: by the reader's own Go on now, past its deadline, or met.
  useEffect(() => {
    const was = seen.current;
    seen.current = wait;
    // Gone before the answer to their Go on now: that answer tells it (`onEnded`).
    if (!was || wait || pending.current === was.id) return;
    const deadline = step?.waitOver === "timedOut" || ((!!was.jobs || !!was.kind) && Date.parse(was.until) <= Date.now());
    setAnnounced(endedBy.current === was.id ? t("wait.announce.youEnded") : t(deadline ? "wait.announce.deadline" : "wait.announce.over"));
  }, [wait, step?.waitOver, t]);
  // Once their confirmation shows, the focus goes to it: the buttons may have gone with the wait.
  useEffect(() => {
    if (!focusLine.current) return;
    focusLine.current = false;
    line.current?.focus();
  }, [said]);
  const until = wait && <time dateTime={wait.until} />;
  const date = wait && format.dateTime(wait.until, DEADLINE);
  return (
    <>
      {/* Mounted once a wait shows, and kept after it, so its end is heard; none for a step that never waited here. */}
      {lastId !== undefined && (
        <p aria-live="polite" className="sr-only">
          {announced}
        </p>
      )}
      {(wait || step?.waitOver || saying) && (
        <div className={chat ? "mt-3 rounded-xl bg-hover px-4 py-3 text-[14px] text-fg" : "mt-1 text-[13px] text-fg"}>
          <div ref={line} tabIndex={-1} className="outline-none">
            {wait ? (
              <p className="flex items-start gap-1.5">
                <Hourglass size={14} className="mt-[3px] shrink-0" aria-hidden />
                <span>
                  {wait.jobs ? (
                    <>
                      {t("wait.jobs", { count: wait.jobs })} · <Trans t={t} i18nKey="wait.until" values={{ date }} components={[until!]} />
                    </>
                  ) : wait.kind ? (
                    <>
                      {t(wait.kind === "pull_request" ? `wait.pull_request_${wait.on ?? "checks"}` : `wait.${wait.kind}`, { number: wait.pullRequest })} ·{" "}
                      <Trans t={t} i18nKey="wait.until" values={{ date }} components={[until!]} />
                    </>
                  ) : (
                    <Trans t={t} i18nKey="wait.time" values={{ date }} components={[until!]} />
                  )}
                </span>
              </p>
            ) : step?.waitOver ? (
              <p>{t(step.waitOver === "timedOut" ? "wait.overDeadline" : "wait.over")}</p>
            ) : null}
            {/* Their own Go on now is read as the focus lands here; a refusal is said at once. */}
            {saying && <p role={saying.alert ? "alert" : undefined}>{saying.text}</p>}
          </div>
          {wait && chat && <p className="mt-1 text-muted">{t("wait.chatHint")}</p>}
          {wait && canAct && (
            <WaitActions
              // One per wait: a dialog opened on a replaced wait closes, rather than moving the new one's deadline.
              key={wait.id}
              runId={runId}
              wait={wait}
              goesOn={goesOn}
              onGoOn={(waitId) => (pending.current = waitId)}
              onSaid={(waitId, text, keep = false) => {
                if (pending.current === waitId) pending.current = undefined;
                setSaid(text === undefined ? undefined : { waitId, text, alert: true, keep });
              }}
              onEnded={(waitId) => {
                pending.current = undefined;
                endedBy.current = waitId;
                // A wait that replaced it has its own line: nothing of this one is said there.
                if (seen.current && seen.current.id !== waitId) return;
                focusLine.current = true;
                setSaid({ waitId, text: t("wait.youEnded"), alert: false, keep: true });
                if (!seen.current) setAnnounced(t("wait.announce.youEnded"));
              }}
            />
          )}
        </div>
      )}
    </>
  );
}

/** Go on now, at once, and Change deadline: for whoever may stop the Job. */
function WaitActions({
  runId,
  wait,
  goesOn,
  onGoOn,
  onSaid,
  onEnded,
}: {
  runId: string;
  wait: Wait;
  goesOn: "then" | "else" | undefined;
  onGoOn: (waitId: string) => void;
  onSaid: (waitId: string, said: string | undefined, keep?: boolean) => void;
  onEnded: (waitId: string) => void;
}) {
  const { t } = useTranslation("runs");
  const [moving, setMoving] = useState(false);
  const hint = useId();
  const goOn = useMutation(
    orpc.runs.goOn.mutationOptions({
      onSuccess: (_, { waitId }) => onEnded(waitId),
      onError: (error, { waitId }) =>
        (error as { code?: string }).code === "CONFLICT" ? onSaid(waitId, t("wait.justEnded"), true) : onSaid(waitId, t("wait.failed")),
    }),
  );
  return (
    <>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          disabled={goOn.isPending}
          aria-describedby={goesOn ? hint : undefined}
          onClick={() => {
            onSaid(wait.id, undefined);
            onGoOn(wait.id);
            goOn.mutate({ runId, waitId: wait.id });
          }}
        >
          {t("wait.goOn")}
        </Button>
        <Button variant="outline" onClick={() => setMoving(true)}>
          {t("wait.change")}
        </Button>
      </div>
      {goesOn && (
        <p id={hint} className="mt-1 text-muted">
          {t(`wait.goesOn.${goesOn}`)}
        </p>
      )}
      {/* Mounted while open: each opening starts from the wait's deadline as it is then. */}
      {moving && (
        <ChangeDeadline
          onOpenChange={setMoving}
          runId={runId}
          wait={wait}
          onGone={() => {
            setMoving(false);
            onSaid(wait.id, t("wait.justEnded"), true);
          }}
        />
      )}
    </>
  );
}

/** The Change deadline dialog: a time between now and 90 days after the wait began, checked here and again by the server. */
function ChangeDeadline({ onOpenChange, runId, wait, onGone }: { onOpenChange: (open: boolean) => void; runId: string; wait: Wait; onGone: () => void }) {
  const { t } = useTranslation("runs");
  const format = useFormat();
  const field = useId();
  const help = useId();
  // As the dialog opens: the furthest it may go, and the earliest the field offers.
  const [{ max, min }] = useState(() => {
    const now = new Date();
    return { max: new Date((wait.made ? Date.parse(wait.made) : now.getTime()) + MAX_WAIT_DAYS * DAY_MS), min: localValue(now) };
  });
  const maxText = format.dateTime(max, DEADLINE);
  const [value, setValue] = useState(() => localValue(new Date(wait.until)));
  const [invalid, setInvalid] = useState(false);
  // The request failed for another reason: the field stays as it is, and saying so is enough.
  const [failed, setFailed] = useState(false);
  const save = useMutation(
    orpc.runs.changeDeadline.mutationOptions({
      onSuccess: () => onOpenChange(false),
      onError: (error) => {
        const { code } = error as { code?: string };
        if (code === "CONFLICT") onGone();
        else if (code === "BAD_REQUEST") setInvalid(true);
        else setFailed(true);
      },
    }),
  );
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    setFailed(false);
    const at = new Date(value);
    if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now() || at > max) return setInvalid(true);
    save.mutate({ runId, waitId: wait.id, dueAt: at.toISOString() });
  };
  return (
    <Dialog open onOpenChange={onOpenChange}>
      {/* The field's help says the limits: no description of its own. */}
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>{t("wait.changeTitle")}</DialogTitle>

        <form onSubmit={submit} className="grid gap-4" noValidate>
          <div className="grid gap-1.5">
            <label htmlFor={field} className="text-[14px] font-medium">
              {t("wait.newDeadline")}
            </label>
            <Input
              id={field}
              type="datetime-local"
              value={value}
              min={min}
              max={localValue(max)}
              onChange={(e) => {
                setValue(e.target.value);
                setInvalid(false);
              }}
              aria-describedby={help}
              aria-invalid={invalid || undefined}
            />
            <p id={help} className={invalid ? "text-[13px] text-danger" : "text-[13px] text-muted"} role={invalid ? "alert" : undefined}>
              {invalid ? t("wait.changeError", { max: maxText }) : t("wait.changeHelp", { max: maxText })}
            </p>
          </div>
          {failed && (
            <p role="alert" className="text-[13px] text-danger">
              {t("wait.changeFailed")}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {t("wait.cancel")}
            </Button>
            {/* Its outcomes are the form's own: a refused time marks the field, a failure says so above. */}
            <SaveButton pending={save.isPending}>{t("wait.save")}</SaveButton>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
