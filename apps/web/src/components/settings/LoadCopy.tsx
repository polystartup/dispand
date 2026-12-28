import type { Message } from "@dispand/domain";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { api } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { begunUpload, forgetUpload, isEncryptedCopy, uploadCopy } from "../../lib/import-file.ts";
import { useText } from "../../lib/message.ts";
import { refusal } from "../../lib/refusal.ts";
import { ConfirmationField, useConfirmation } from "./Confirmation.tsx";
import { LoadDone } from "./LoadDone.tsx";
import { actions, control, type Done, LongList, type Review } from "./LoadParts.tsx";
import { LoadReview } from "./LoadReview.tsx";

const STEPS = ["file", "passphrase", "upload", "check", "review", "load"] as const;
type Step = (typeof STEPS)[number];
type Space = { workspaceId: string; name: string };

/** What a refusal comes to for a person; the rest of what a file can have wrong is damage. */
const KINDS_OF: Record<string, "passphrase" | "notCopy" | "newer" | "room" | "limit" | "workspace" | "confirm"> = {
  "archive.wrongPassphrase": "passphrase",
  "archive.notArchive": "notCopy",
  "archive.container": "notCopy",
  "archive.wrongKey": "notCopy",
  "archive.workFactor": "notCopy",
  "archive.newer": "newer",
  "archive.tooManyHeld": "limit",
  "archive.tooLargeInAll": "limit",
  "import.noRoom": "room",
  "import.filesLimit": "limit",
  "import.noFiles": "limit",
  "import.notEmpty": "workspace",
  "import.changed": "workspace",
  "workspace.held": "workspace",
  "export.notConfirmed": "confirm",
  "export.signInAgain": "confirm",
};
type Kind = (typeof KINDS_OF)[string] | "damaged" | "stopped";
/** `said`: the server's own reasons. `again`: the same file may go on. */
type Failure = { kind: Kind; at: Step; said: Message[] };
const kindOf = (key: string): Kind => KINDS_OF[key] ?? (key.startsWith("archive.") ? "damaged" : "stopped");
/** The same file is of no use: only another one, or a new download of it. */
const needsAnother = ({ kind, at }: Failure) => kind === "damaged" || kind === "notCopy" || at === "file";

/** The one answer of a check or a load, which may take minutes. */
async function answerOf<T>(stream: Promise<AsyncIterable<T>>): Promise<T> {
  // Symbol.asyncIterator is a fixed well-known symbol, not a name from input.
  // nosemgrep
  const answers = (await stream)[Symbol.asyncIterator]();
  const first = await answers.next();
  await answers.return?.();
  if (first.done) throw new Error("It ended without an answer");
  return first.value;
}

/** Where the load is, and what moves it on. */
function useLoad(workspaceId: string, onLoaded: () => void) {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>("file");
  const [file, setFile] = useState<File>();
  const [passphrase, setPassphrase] = useState("");
  const [upload, setUpload] = useState({ sent: 0, retrying: false });
  const [review, setReview] = useState<Review>();
  const [done, setDone] = useState<Done>();
  const [failure, setFailure] = useState<Failure>();
  // Left, the page ends what it waits for: an upload goes on another time, and a load that hasn't committed is undone.
  const leaving = useRef(new AbortController());
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    return () => left.abort();
  }, []);
  const fail = (at: Step, said: Message[]) => {
    const kind = said[0] ? kindOf(said[0].key) : "stopped";
    const asked = kind === "passphrase" || kind === "confirm";
    if (asked) setStep("passphrase");
    setFailure({ kind, at: asked ? "passphrase" : at, said });
  };
  const failed = (at: Step, error: unknown) => {
    if (leaving.current.signal.aborted) return;
    const said = (error as { data?: Partial<Message> } | null)?.data;
    fail(at, said?.key ? [said as Message] : []);
  };
  const go = async (chosen: File, words: string) => {
    const { signal } = leaving.current;
    let at: Step = "upload";
    setFailure(undefined);
    setUpload({ sent: 0, retrying: false });
    setStep(at);
    try {
      const refused = await uploadCopy(workspaceId, chosen, signal, (sent, retrying) => setUpload({ sent, retrying }));
      if (refused) return fail(at, [refused]);
      at = "check";
      setStep(at);
      const found = await answerOf(api.organization.importReview({ workspaceId, passphrase: words }, { signal }));
      if (!found.ok) return fail(at, found.refused);
      setReview(found);
      setStep("review");
    } catch (error) {
      failed(at, error);
    }
  };
  const load = async () => {
    setFailure(undefined);
    setStep("load");
    try {
      const loaded = await answerOf(api.organization.importRun({ workspaceId, passphrase }, { signal: leaving.current.signal }));
      if (!loaded.ok) return fail("load", loaded.refused);
      forgetUpload(workspaceId);
      setPassphrase("");
      setDone(loaded);
      void queryClient.invalidateQueries();
      onLoaded();
    } catch (error) {
      failed("load", error);
    }
  };
  const another = () => {
    // Sent again from its beginning, even when it is the same one.
    forgetUpload(workspaceId);
    setFailure(undefined);
    setFile(undefined);
    setReview(undefined);
    setPassphrase("");
    setStep("file");
  };
  const choose = (chosen: File) => {
    setFailure(undefined);
    setFile(chosen);
    setStep("passphrase");
  };
  return {
    ...{ step, file, passphrase, setPassphrase, upload, review, done, failure, another, choose, fail },
    ...{ go: () => void go(file!, passphrase), load: () => void load() },
  };
}

/** Loads an encrypted copy into the workspace, a step at a time. `onLoaded`: the workspace is another one from then on. */
export function LoadCopy({ workspace, onLoaded }: { workspace: Space; onLoaded: () => void }) {
  const { t } = useTranslation("settings");
  const format = useFormat();
  const { step, file, passphrase, setPassphrase, upload, review, done, failure, another, choose, fail, go, load } = useLoad(workspace.workspaceId, onLoaded);
  // A step that opens, or goes on after a failure, takes the focus from the button that is gone; a failure takes it itself.
  const heading = useRef<HTMLHeadingElement>(null);
  const before = useRef({ step, failure });
  useEffect(() => {
    const changed = before.current.step !== step || before.current.failure !== failure;
    before.current = { step, failure };
    if (changed && !failure) heading.current?.focus();
  }, [step, failure]);

  if (done && review) return <LoadDone done={done} workspace={review.from.workspace} invites={review.accounts.rule === "shared"} />;
  const at = STEPS.indexOf(step);
  const body: Record<Step, () => ReactNode> = {
    file: () => <ChooseFile workspaceId={workspace.workspaceId} onFile={choose} onRefused={(said) => fail("file", said)} />,
    passphrase: () => <PassphraseStep value={passphrase} onChange={setPassphrase} wrong={failure?.kind === "passphrase"} onAnother={another} onDone={go} />,
    upload: () => (
      <div className="space-y-2 text-[14px]">
        <progress aria-label={t("transfer.upload.progress")} max={file!.size} value={upload.sent} className="h-2 w-full accent-[var(--color-accent)]" />
        <p>{t("transfer.upload.sent", { sent: format.size(upload.sent), total: format.size(file!.size) })}</p>
        <p role="status" className="empty:hidden">
          {upload.retrying && t("transfer.upload.retrying")}
        </p>
        <p className="text-muted">{t("transfer.upload.keep")}</p>
      </div>
    ),
    check: () => <p className="text-[14px]">{t("transfer.check.running")}</p>,
    review: () => (
      <div className="space-y-6">
        <LoadReview review={review!} />
        <div className={actions}>
          <ConfirmLoad workspace={workspace} replaces={review!.target === "moved"} onConfirmed={load} />
          <Button type="button" variant="outline" className={control} onClick={another}>
            {t("transfer.another")}
          </Button>
        </div>
      </div>
    ),
    load: () => <p className="text-[14px]">{t("transfer.loading")}</p>,
  };
  return (
    <>
      <p role="status" className="sr-only">
        {t("transfer.step", { number: at + 1, total: STEPS.length, name: t(`transfer.steps.${step}`) })}
      </p>
      <ol className="space-y-3">
        {STEPS.map((name, i) => (
          <li
            key={name}
            aria-current={i === at ? "step" : undefined}
            className={cn("rounded-2xl px-4 py-3 sm:px-5", i === at && "bg-surface py-5 shadow-card")}
          >
            <h2
              ref={i === at ? heading : undefined}
              tabIndex={i === at ? -1 : undefined}
              className={cn("flex items-baseline gap-2 text-[15px] font-medium outline-none", i !== at && "text-muted")}
            >
              <span aria-hidden>{i + 1}.</span>
              {t(`transfer.steps.${name}`)}
            </h2>
            {name === "file" && file && (
              <p className="mt-1 text-[13px] text-muted wrap-anywhere">{t("transfer.file.chosen", { name: file.name, size: format.size(file.size) })}</p>
            )}
            {i === at && (
              <div className="mt-4 space-y-4">
                {failure && (
                  <Failed
                    failure={failure}
                    onAgain={needsAnother(failure) || failure.at === "passphrase" ? undefined : go}
                    onAnother={failure.at === "file" || failure.at === "passphrase" ? undefined : another}
                  />
                )}
                {(!failure || failure.at === "file" || failure.at === "passphrase") && body[name]()}
              </div>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}

/** What went wrong, which takes the focus, and what the owner can do. */
function Failed({ failure: { kind, at, said }, onAgain, onAnother }: { failure: Failure; onAgain?: () => void; onAnother?: () => void }) {
  const { t } = useTranslation("settings");
  const text = useText();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), [kind, at, said]);
  // A key of the server's with words of its own; without one, what the step's end means.
  const how = kind === "stopped" && at !== "passphrase" && at !== "review" ? at : undefined;
  return (
    <>
      <div role="alert" className="space-y-2 text-[14px]">
        <h3 ref={title} tabIndex={-1} className="font-medium text-danger outline-none">
          {how ? t(`transfer.failure.stopped.${how}`) : t(`transfer.failure.${kind as Exclude<Kind, "stopped">}`)}
        </h3>
        {said.length > 0 && kind !== "passphrase" && kind !== "notCopy" && <LongList of={{ listed: said, more: 0 }} item={text} />}
        {how && said.length === 0 && <p>{t(`transfer.failure.how.${how}`)}</p>}
      </div>
      {(onAgain || onAnother) && (
        <div className={actions}>
          {onAgain && (
            <Button type="button" className={control} onClick={onAgain}>
              {t("transfer.again")}
            </Button>
          )}
          {onAnother && (
            <Button type="button" variant={onAgain ? "outline" : "default"} className={control} onClick={onAnother}>
              {t("transfer.another")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function ChooseFile({ workspaceId, onFile, onRefused }: { workspaceId: string; onFile: (file: File) => void; onRefused: (said: Message[]) => void }) {
  const { t } = useTranslation("settings");
  const id = useId();
  const [chosen, setChosen] = useState<File>();
  /** The file whose upload stopped, to go on with. */
  const [waiting, setWaiting] = useState<string | null>(null);
  // Read once hydrated: the server has no localStorage.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setWaiting(begunUpload(workspaceId)), [workspaceId]);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!chosen) return;
        isEncryptedCopy(chosen).then(
          (is) => (is ? onFile(chosen) : onRefused([{ key: "archive.notArchive" }])),
          () => onRefused([]),
        );
      }}
    >
      {waiting !== null && <p className="text-[14px] wrap-anywhere">{t("transfer.file.waiting", { name: waiting })}</p>}
      <div className="space-y-1.5">
        <label htmlFor={id} className="block text-[13px] font-medium text-muted">
          {t("transfer.file.label")}
        </label>
        <Input id={id} type="file" className="py-2" onChange={(e) => setChosen(e.target.files?.[0])} />
      </div>
      <div className={actions}>
        <Button type="submit" className={control} disabled={!chosen}>
          {t("transfer.continue")}
        </Button>
      </div>
    </form>
  );
}

/** The passphrase, and who the owner is: an upload begins, and a check, only for someone who confirmed it in the last five minutes. */
function PassphraseStep({
  value,
  onChange,
  wrong,
  onAnother,
  onDone,
}: {
  value: string;
  onChange: (next: string) => void;
  wrong: boolean;
  onAnother: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const [shown, setShown] = useState(false);
  const { error, busy, confirmation, submit } = useConfirmed(onDone);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (value !== "") submit();
      }}
    >
      <div className="space-y-1.5">
        <label htmlFor={id} className="block text-[13px] font-medium text-muted">
          {t("transfer.passphrase.label")}
        </label>
        <div className="flex gap-2">
          <Input
            id={id}
            type={shown ? "text" : "password"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={1000}
            value={value}
            disabled={busy}
            aria-invalid={wrong || undefined}
            onChange={(e) => onChange(e.target.value)}
          />
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            aria-label={t(`transfer.passphrase.${shown ? "hide" : "show"}Named`)}
            onClick={() => setShown(!shown)}
          >
            {t(`transfer.passphrase.${shown ? "hide" : "show"}`)}
          </Button>
        </div>
      </div>
      <ConfirmationField confirmation={confirmation} disabled={busy} />
      {error}
      <div className={actions}>
        <Button type="submit" className={control} disabled={busy || value === "" || !confirmation.ready}>
          {t("transfer.continue")}
        </Button>
        <Button type="button" variant="outline" className={control} disabled={busy} onClick={onAnother}>
          {t("transfer.another")}
        </Button>
      </div>
    </form>
  );
}

/** Confirms who the owner is where that is needed, then goes on; else says why not. */
function useConfirmed(onDone: () => void) {
  const { t } = useTranslation("common");
  const confirmation = useConfirmation();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string>();
  const submit = () => {
    if (!confirmation.ready || busy) return;
    setBusy(true);
    setRefused(undefined);
    confirmation
      .confirm()
      .then(onDone, (error: unknown) => setRefused(refusal(error, t("errors.generic"), ["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS"])))
      .finally(() => setBusy(false));
  };
  const error = refused && (
    <p role="alert" className="text-[13px] text-danger">
      {refused}
    </p>
  );
  return { confirmation, busy, error, submit };
}

/** The last word before the workspace changes: what loading does, and who asks for it. */
function ConfirmLoad({ workspace, replaces, onConfirmed }: { workspace: Space; replaces: boolean; onConfirmed: () => void }) {
  const { t } = useTranslation("settings");
  const [open, setOpen] = useState(false);
  const loading = useRef(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className={control}>{t("transfer.review.load")}</Button>
      </DialogTrigger>
      <DialogContent onCloseAutoFocus={(event) => loading.current && event.preventDefault()}>
        <DialogTitle>{t("transfer.confirm.title", { workspace: workspace.name })}</DialogTitle>
        <DialogDescription asChild>
          <div className="space-y-2">
            {replaces && <p className="font-medium">{t("transfer.confirm.replaces", { workspace: workspace.name })}</p>}
            <p>{t("transfer.confirm.whole")}</p>
            <p>{t("transfer.confirm.trust")}</p>
          </div>
        </DialogDescription>
        <ConfirmLoadForm
          onConfirmed={() => {
            loading.current = true;
            setOpen(false);
            onConfirmed();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function ConfirmLoadForm({ onConfirmed }: { onConfirmed: () => void }) {
  const { t } = useTranslation(["settings", "common"]);
  const { error, busy, confirmation, submit } = useConfirmed(onConfirmed);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <ConfirmationField confirmation={confirmation} disabled={busy} />
      {error}
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:justify-start">
        <Button type="submit" className={control} disabled={busy || !confirmation.ready}>
          {t("transfer.confirm.load")}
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
