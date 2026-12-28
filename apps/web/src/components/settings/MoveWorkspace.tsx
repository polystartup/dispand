import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { api, orpc } from "../../lib/api.ts";
import { downloadExport } from "../../lib/export-file.ts";
import { messageText } from "../../lib/message.ts";
import { refusal } from "../../lib/refusal.ts";
import { ConfirmationField, useConfirmation } from "./Confirmation.tsx";
import { PassphraseFields, passphraseProblem } from "./Passphrase.tsx";
import { List } from "./parts.tsx";

const PURPOSES = ["move", "backup"] as const;
type Purpose = (typeof PURPOSES)[number];
type AtWork = Awaited<ReturnType<typeof api.organization.workLeft>>["atWork"];
type Runner = Extract<AtWork[number], { kind: "runner" }>;
/** What the server says is at work when it refuses the hold: something that began since it was asked. */
const busyWith = (error: unknown): AtWork | undefined => (error as { data?: { atWork?: AtWork } } | null)?.data?.atWork;
const keyOf = (error: unknown) => (error as { data?: { key?: string } } | null)?.data?.key;
/** Whether the server refused it as the owner's confirmation ran out, as it may during a long wait: they confirm again. */
const unconfirmed = (error: unknown) => ["export.notConfirmed", "export.signInAgain"].includes(keyOf(error) ?? "");
/** How often what is still at work is asked again. */
const ASK_AGAIN_MS = 5_000;
type Space = { workspaceId: string; name: string };
/** Each control full width on a phone, stacked, the main one first. */
const control = "w-full sm:w-auto";
const actions = "flex flex-col gap-2 sm:flex-row-reverse sm:justify-start";

/** Taking the tab's workspace elsewhere, a copy of it, or a copy into it (`onLoad` opens its page): its organization's owner's only. */
export function MoveWorkspace({ workspace, onLoad }: { workspace: Space; onLoad: () => void }) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <section aria-labelledby="move-workspace" className="mt-8">
      <h2 id="move-workspace" className="mb-3 text-[17px] font-medium tracking-tight">
        {t("moveWorkspace.title")}
      </h2>
      <List>
        <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4">
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button variant="outline" className={control}>
                {t("moveWorkspace.download")}
              </Button>
            </DialogTrigger>
            <DialogContent
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                title.current?.focus();
              }}
            >
              <DialogTitle ref={title} tabIndex={-1} className="outline-none">
                {t("exportCopy.title", { workspace: workspace.name })}
              </DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-2">
                  <p>{t("exportCopy.everything")}</p>
                  <p>{t("exportCopy.readers", { workspace: workspace.name })}</p>
                </div>
              </DialogDescription>
              <Checked workspace={workspace} />
            </DialogContent>
          </Dialog>
        </li>
        <LoadRow workspaceId={workspace.workspaceId} onLoad={onLoad} />
      </List>
    </section>
  );
}

/** Where a copy goes into the workspace: only an empty one, or one moved away, or it says why not. */
function LoadRow({ workspaceId, onLoad }: { workspaceId: string; onLoad: () => void }) {
  const { t, i18n } = useTranslation("settings");
  const id = useId();
  const status = useQuery(orpc.organization.importStatus.queryOptions({ input: { workspaceId }, gcTime: 0, staleTime: 0 }));
  const refused = status.data?.refused;
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-4">
      <div className="min-w-0 text-[14px]">
        <h3 id={`${id}-title`} className="font-medium">
          {t("transfer.row.title")}
        </h3>
        <p id={`${id}-into`} className="text-muted">
          {t("transfer.row.into")}
        </p>
        {refused && (
          <p id={`${id}-refused`} className="mt-1 text-muted">
            {refused.key === "import.notEmpty" ? t("transfer.row.notEmpty") : messageText(i18n, refused)}
          </p>
        )}
      </div>
      <Button
        variant="outline"
        className={control}
        disabled={status.isPending || !!refused}
        aria-describedby={`${id}-title ${id}-${refused ? "refused" : "into"}`}
        onClick={onLoad}
      >
        {t("transfer.row.open")}
      </Button>
    </li>
  );
}

/** What the file would change or can't hold, first; then the choice, which it lets the owner make. */
function Checked({ workspace }: { workspace: Space }) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  // Asked as the dialog opens, never kept: the workspace goes on changing.
  const input = { workspaceId: workspace.workspaceId };
  const plan = useQuery({
    queryKey: orpc.organization.exportPlan.key({ input }),
    queryFn: async ({ signal }) => {
      // One answer, once a check that may take minutes is over.
      const answers = (await api.organization.exportPlan(input, { signal }))[Symbol.asyncIterator](); // nosemgrep
      const first = await answers.next();
      void answers.return?.();
      if (first.done) throw new Error("The check ended without an answer");
      return first.value;
    },
    ...{ gcTime: 0, staleTime: Infinity, retry: false },
  });
  if (plan.isError)
    return (
      <>
        <p role="alert" className="text-[14px] text-danger">
          {t("exportCopy.refused", { reason: refusal(plan.error, t("exportCopy.checkFailed")) })}
        </p>
        <div className={actions}>
          <Button className={control} disabled={plan.isFetching} onClick={() => void plan.refetch()}>
            {t("exportCopy.checkAgain")}
          </Button>
          <DialogClose asChild>
            <Button variant="outline" className={control}>
              {t("common:actions.cancel")}
            </Button>
          </DialogClose>
        </div>
      </>
    );
  if (!plan.data)
    return (
      <p role="status" className="text-[14px] text-muted">
        {t("exportCopy.checking")}
      </p>
    );
  const { changes, more, signUpAgain, shared } = plan.data;
  return (
    <>
      {changes.length > 0 && (
        <section aria-labelledby="export-changes" className="space-y-1 text-[13px]">
          <h3 id="export-changes" className="font-medium">
            {t("exportCopy.changes", { count: changes.length + more })}
          </h3>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls, by keyboard too */}
          <ul tabIndex={0} aria-labelledby="export-changes" className="max-h-40 list-disc overflow-y-auto pl-5 text-muted wrap-anywhere">
            {changes.map((change, i) => (
              <li key={i}>{messageText(i18n, change)}</li>
            ))}
            {more > 0 && <li>{t("exportCopy.more", { count: more })}</li>}
          </ul>
        </section>
      )}
      <p className="text-[13px] text-muted">{t(shared ? "exportCopy.ownSignIn" : "exportCopy.passwords")}</p>
      {!shared && signUpAgain > 0 && <p className="text-[13px] text-muted">{t("exportCopy.signUpAgain", { count: signUpAgain })}</p>}
      <ExportForm workspace={workspace} onCut={() => void plan.refetch()} shared={shared} />
    </>
  );
}

/** What the copy is for: a move, or a backup that keeps the workspace working. */
function PurposeChoice({
  workspace,
  purpose,
  disabled,
  onChoose,
}: {
  workspace: Space;
  purpose: Purpose;
  disabled: boolean;
  onChoose: (purpose: Purpose) => void;
}) {
  const { t } = useTranslation("settings");
  const name = useId();
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="mb-2 text-[13px] font-medium text-muted">{t("exportCopy.purpose")}</legend>
      {PURPOSES.map((value) => (
        <label key={value} className="flex items-start gap-2.5 text-[14px]">
          <input type="radio" name={name} value={value} checked={purpose === value} onChange={() => onChoose(value)} className="mt-1 size-4 shrink-0" />
          <span className="min-w-0 wrap-anywhere">{t(`exportCopy.${value}`, { workspace: workspace.name })}</span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * `onCut`: the file stopped before its end, which says no reason: the check does, if the workspace changed since. `shared`: several organizations
 * share the install, where a copy is only an export, so there is nothing to choose.
 */
function ExportForm({ workspace, onCut, shared }: { workspace: Space; onCut: () => void; shared: boolean }) {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();
  const [purpose, setPurpose] = useState<Purpose>("backup");
  const [passphrase, setPassphrase] = useState({ first: "", again: "" });
  const [asked, setAsked] = useState(false);
  const confirmation = useConfirmation();
  const leaving = useRef(new AbortController());
  const { workspaceId } = workspace;
  /** Set while the workspace gets ready to move: until when what runs is given to end, when getting ready ends by itself, and what still runs. */
  const [waiting, setWaiting] = useState<{ until: Date; endsAt: Date; atWork: AtWork } | null>(null);
  const [lapsed, setLapsed] = useState(false);
  const readying = useRef(false);
  const endsAt = useRef<Date | null>(null);
  /** Counts the cancels: an answer to getting ready asked before one is late, and comes to nothing. */
  const cancels = useRef(0);
  /** Set while a cancel waits for the server: no move starts meanwhile, whatever a poll of what is at work answers. */
  const cancelling = useRef(false);
  /** Said done only once the server stopped getting ready: one that fails throws, and the workspace is still said to get ready. */
  const cancel = async () => {
    cancels.current++;
    cancelling.current = true;
    try {
      if (readying.current) {
        await api.organization.cancelReadying({ workspaceId });
        readying.current = false;
      }
    } finally {
      cancelling.current = false;
    }
    setWaiting(null);
  };
  // Closed, the dialog leaves the download, and the server ends the export; or it stops getting ready, and new Jobs start again.
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    return () => {
      left.abort();
      if (readying.current) void api.organization.cancelReadying({ workspaceId }).catch(() => {});
    };
  }, [workspaceId]);
  const getReady = async () => {
    // Closed while the owner confirmed who they are, or while it started: the workspace doesn't stay getting ready.
    const { signal } = leaving.current;
    if (signal.aborted || cancelling.current) return false;
    readying.current = true;
    const round = cancels.current;
    const { atWork, ...times } = await api.organization.readyWorkspace({ workspaceId });
    if (signal.aborted || round !== cancels.current) {
      readying.current = false;
      await api.organization.cancelReadying({ workspaceId });
      return false;
    }
    endsAt.current = times.endsAt;
    setLapsed(false);
    setWaiting(atWork.length > 0 ? { ...times, atWork } : null);
    return atWork.length === 0;
  };
  const download = useMutation({
    /** Whether the file is saved: not while something is still at work. */
    mutationFn: async () => {
      await confirmation.confirm();
      if (purpose === "move" && !(await getReady())) return false;
      await downloadExport({ workspaceId, purpose, passphrase: passphrase.first }, leaving.current.signal);
      readying.current = false;
      return true;
    },
    onError: async (error) => {
      const atWork = busyWith(error);
      if (atWork) return setWaiting({ until: new Date(), endsAt: endsAt.current ?? new Date(), atWork });
      // Asked again for the confirmation, the workspace still getting ready: its Jobs stay ended.
      if (unconfirmed(error)) return setWaiting(null);
      await cancel().catch(() => {});
      if (!(error instanceof ORPCError) && !leaving.current.signal.aborted) onCut();
    },
    onSettled: () => {
      void confirmation.refresh();
      // The banner of a workspace held to move.
      void queryClient.invalidateQueries({ queryKey: orpc.workspace.held.key() });
    },
  });
  // A backup keeps the workspace working: a move's getting ready, asked before, stops first.
  const leaveMove = useMutation({ mutationFn: cancel, onSuccess: () => setPurpose("backup") });
  const problem = passphraseProblem(passphrase);
  // Switching to a backup waits for its cancel: nothing else starts meanwhile.
  const busy = download.isPending || leaveMove.isPending;
  if (waiting)
    return (
      <StillAtWork
        {...waiting}
        {...{ workspace, getReady, cancel, moving: busy }}
        onWork={(atWork) => setWaiting({ ...waiting, atWork })}
        onOver={() => download.mutate()}
        onLapsed={() => {
          setLapsed(true);
          // It ended by itself: nothing waits on the server's answer.
          void cancel().catch(() => setWaiting(null));
        }}
      />
    );
  if (download.data === true)
    return (
      <>
        <p role="status" className="text-[14px]">
          {t(`exportCopy.done.${purpose}`, { workspace: workspace.name })}
        </p>
        <div className={actions}>
          <DialogClose asChild>
            <Button className={control}>{t("exportCopy.close")}</Button>
          </DialogClose>
        </div>
      </>
    );
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setAsked(true);
        if (!problem && confirmation.ready && !busy) download.mutate();
      }}
    >
      {!shared && (
        <PurposeChoice
          {...{ workspace, purpose }}
          disabled={busy}
          onChoose={(value) => (value === "backup" && readying.current ? leaveMove.mutate() : setPurpose(value))}
        />
      )}
      {leaveMove.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(leaveMove.error, t("exportCopy.atWork.failed"))}
        </p>
      )}
      {purpose === "move" && <EndedSessions workspaceId={workspaceId} />}
      <PassphraseFields value={passphrase} onChange={setPassphrase} problem={asked ? problem : null} disabled={busy} />
      <ConfirmationField confirmation={confirmation} disabled={busy} />
      {download.isError && !busyWith(download.error) && (
        <p role="alert" className="text-[13px] text-danger">
          {purpose === "move" && keyOf(download.error) === "export.notConfirmed"
            ? t("exportCopy.confirmAgain")
            : refusal(download.error, t("exportCopy.failed"), ["BAD_REQUEST", "CONFLICT", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS"])}
        </p>
      )}
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {download.isPending ? t("exportCopy.downloading") : lapsed && t("exportCopy.atWork.lapsed")}
      </p>
      <div className={actions}>
        <Button type="submit" className={control} disabled={busy || !confirmation.ready}>
          {t("exportCopy.download")}
        </Button>
        <DialogClose asChild>
          <Button type="button" variant="outline" className={control}>
            {t("common:actions.cancel")}
          </Button>
        </DialogClose>
      </div>
    </form>
  );
}

/** What getting ready does to every session, said before the owner starts it: which of them may lose something, as far as their runners said. */
function EndedSessions({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation("settings");
  const { data } = useQuery({ ...orpc.organization.workLeft.queryOptions({ input: { workspaceId } }), gcTime: 0 });
  const background = data?.background ?? [];
  return (
    <div className="space-y-1 text-[13px] text-muted">
      <p>{t("exportCopy.idle.ends")}</p>
      {background.length > 0 && (
        <section aria-labelledby="idle-background">
          <h3 id="idle-background">{t("exportCopy.idle.background", { count: background.length })}</h3>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls, by keyboard too */}
          <ul tabIndex={0} aria-labelledby="idle-background" className="max-h-40 list-disc overflow-y-auto pl-5 wrap-anywhere">
            {background.map((chat, i) => (
              <li key={i}>{t("exportCopy.idle.chat", chat)}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Asks before a runner that blocks the move is marked gone, in the dialog's place: what that does, and what it doesn't. */
function MarkGone({ workspaceId, runner, onDone }: { workspaceId: string; runner: Runner; onDone: () => void }) {
  const { t } = useTranslation("settings");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const mark = useMutation({ mutationFn: () => api.organization.markRunnerGone({ workspaceId, runnerId: runner.runnerId }), onSuccess: onDone });
  return (
    <>
      <section aria-labelledby="mark-gone" className="space-y-2 text-[14px]">
        <h3 id="mark-gone" ref={heading} tabIndex={-1} className="font-medium outline-none wrap-anywhere">
          {t("exportCopy.gone.title", { name: runner.name })}
        </h3>
        <p>{t("exportCopy.gone.what")}</p>
        <p>{t("exportCopy.gone.fails")}</p>
      </section>
      {mark.isError && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(mark.error, t("exportCopy.gone.failed"))}
        </p>
      )}
      <div className={actions}>
        <Button variant="destructive" className={control} disabled={mark.isPending} onClick={() => mark.mutate()}>
          {t("exportCopy.gone.confirm")}
        </Button>
        <Button variant="outline" className={control} disabled={mark.isPending} onClick={onDone}>
          {t("exportCopy.gone.keep")}
        </Button>
      </div>
    </>
  );
}

/**
 * What keeps the workspace from being held, asked again until nothing does: then the move goes on by itself. The owner waits,
 * stops it, or cancels, and marks gone a runner that won't be back; no new Job starts meanwhile.
 */
function StillAtWork({
  workspace,
  until,
  endsAt,
  atWork,
  moving,
  getReady,
  cancel,
  onWork,
  onOver,
  onLapsed,
}: {
  workspace: Space;
  until: Date;
  endsAt: Date;
  atWork: AtWork;
  moving: boolean;
  getReady: () => Promise<boolean>;
  cancel: () => Promise<void>;
  onWork: (atWork: AtWork) => void;
  onOver: () => void;
  /** Getting ready ended by itself: new Jobs start again. */
  onLapsed: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { workspaceId } = workspace;
  const [late, setLate] = useState(false);
  const minutesLeft = () => Math.max(1, Math.ceil((endsAt.getTime() - Date.now()) / 60_000));
  const [left, setLeft] = useState(minutesLeft);
  const [leaving, setLeaving] = useState<Runner | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [leaving]);
  const latest = useRef({ onWork, onOver, onLapsed, minutesLeft });
  useEffect(() => {
    latest.current = { onWork, onOver, onLapsed, minutesLeft };
  });
  useEffect(() => {
    if (moving) return;
    let gone = false;
    const ask = async () => {
      if (Date.now() >= endsAt.getTime()) return latest.current.onLapsed();
      setLeft(latest.current.minutesLeft());
      setLate(Date.now() >= until.getTime());
      // One that fails is asked again.
      const now = await api.organization.workLeft({ workspaceId }).catch(() => null);
      if (gone || !now) return;
      if (now.atWork.length > 0) latest.current.onWork(now.atWork);
      else latest.current.onOver();
    };
    const timer = setInterval(() => void ask(), ASK_AGAIN_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [workspaceId, until, endsAt, moving]);
  const stop = useMutation({ mutationFn: () => api.organization.stopAtWork({ workspaceId }) });
  const wait = useMutation({ mutationFn: async () => (await getReady()) && onOver(), onSuccess: () => setLate(false) });
  const stopReadying = useMutation({ mutationFn: cancel });
  const stoppable = atWork.filter((work) => work.kind === "job" || work.kind === "session").length;
  const said = (work: AtWork[number]) => {
    if (work.kind === "delivery") return t("exportCopy.atWork.delivery", { count: work.count });
    if (work.kind === "runner") return t(`exportCopy.atWork.${work.why}`, { name: work.name });
    if (work.kind !== "session") return t(`exportCopy.atWork.${work.kind}`, { name: work.name });
    if (work.runner === undefined) return t("exportCopy.atWork.sessionHere", { name: work.name });
    return t(work.name ? "exportCopy.atWork.session" : "exportCopy.atWork.sessionUnnamed", { name: work.name, runner: work.runner });
  };
  if (leaving) return <MarkGone workspaceId={workspaceId} runner={leaving} onDone={() => setLeaving(null)} />;
  return (
    <>
      <section aria-labelledby="still-at-work" className="space-y-2 text-[14px]">
        <h3 id="still-at-work" ref={heading} tabIndex={-1} className="font-medium outline-none">
          {t(late ? "exportCopy.atWork.late" : "exportCopy.atWork.title", { workspace: workspace.name })}
        </h3>
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls, by keyboard too */}
        <ul tabIndex={0} aria-labelledby="still-at-work" className="max-h-40 list-disc overflow-y-auto pl-5 text-muted wrap-anywhere">
          {atWork.map((work, i) => (
            <li key={i}>
              {said(work)}
              {work.kind === "runner" && (
                <Button variant="link" className="h-auto p-0 pl-1.5 text-[14px]" disabled={moving} onClick={() => setLeaving(work)}>
                  {t("exportCopy.gone.mark", { name: work.name })}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p role="status" className="text-[13px] text-muted">
          {t(late ? "exportCopy.atWork.choose" : "exportCopy.atWork.waiting")}
        </p>
        <p className="text-[13px] text-muted">{t("exportCopy.atWork.left", { count: left })}</p>
      </section>
      {(stop.isError || wait.isError || stopReadying.isError) && (
        <p role="alert" className="text-[13px] text-danger">
          {refusal(stop.error ?? wait.error ?? stopReadying.error, t("exportCopy.atWork.failed"))}
        </p>
      )}
      <div className={actions}>
        {late && (
          <Button className={control} disabled={wait.isPending || moving} onClick={() => wait.mutate()}>
            {t("exportCopy.atWork.wait")}
          </Button>
        )}
        {stoppable > 0 && (
          <Button variant={late ? "outline" : "default"} className={control} disabled={stop.isPending || moving} onClick={() => stop.mutate()}>
            {t("exportCopy.atWork.stop", { count: stoppable })}
          </Button>
        )}
        <Button variant="outline" className={control} disabled={moving || stopReadying.isPending} onClick={() => stopReadying.mutate()}>
          {t("exportCopy.atWork.cancel")}
        </Button>
      </div>
    </>
  );
}
