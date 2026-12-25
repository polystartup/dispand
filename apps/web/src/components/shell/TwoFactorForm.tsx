import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  answerLost,
  bareCode,
  codeErrorMessage,
  confirmTwoFactor,
  renewBackupCodes,
  sessionEnded,
  startTwoFactor,
  stopTwoFactor,
  twoFactorState,
} from "../../lib/auth-call.ts";
import { useFormat } from "../../lib/format.ts";
import { FormError } from "../auth/AuthCard.tsx";
import { focusOnMount } from "../settings/parts.tsx";

const STATE = ["two-factor"];

type Step =
  | { at: "password"; email: string }
  | { at: "scan"; email: string; totpURI: string; backupCodes: string[] }
  | { at: "codes"; email: string; backupCodes: string[]; renewed: boolean };

/**
 * Two-factor sign-in, in Your profile: its state, the steps that turn it on, and the dialogs that turn it off or make new backup codes.
 * The secret and the codes live only in the open step; `onCodes` is told when backup codes appear and go. No step can be left while its
 * call runs, so the codes shown are always the last ones made.
 */
export function TwoFactorForm({ onCodes }: { onCodes?: (shown: boolean) => void }) {
  const { t } = useTranslation(["shell", "common"]);
  const client = useQueryClient();
  const state = useQuery({ queryKey: STATE, queryFn: twoFactorState, gcTime: 0, retry: false });
  const [step, setStep] = useState<Step | null>(null);
  // The answer to a code, or to new backup codes, never came: if two-factor is on, its backup codes were never shown.
  const [unanswered, setUnanswered] = useState(false);
  const [said, setSaid] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const turned = (on: boolean, email: string) => client.setQueryData<typeof state.data>(STATE, { on, email });
  const reread = () => client.resetQueries({ queryKey: STATE });
  const go = (next: Step | null) => {
    setStep(next);
    setSaid("");
    if (!next) title.current?.focus();
  };
  const showCodes = (email: string, backupCodes: string[], renewed: boolean) => {
    setUnanswered(false);
    go({ at: "codes", email, backupCodes, renewed });
  };
  const cancel = () => {
    void reread();
    go(null);
  };

  function content() {
    if (step?.at === "password")
      return (
        <>
          <StepTitle>{t("twoFactor.stepPassword")}</StepTitle>
          <PasswordStep
            hint={t("twoFactor.password")}
            submit={t("twoFactor.continue")}
            submitting={t("twoFactor.checkingPassword")}
            cancel={t("common:actions.cancel")}
            onCancel={cancel}
            onPassword={async (password) => go({ at: "scan", email: step.email, ...(await startTwoFactor(password)) })}
          />
        </>
      );
    if (step?.at === "scan")
      return (
        <>
          <StepTitle>{t("twoFactor.stepScan")}</StepTitle>
          <ScanStep
            totpURI={step.totpURI}
            onCancel={cancel}
            onCode={async (code) => {
              try {
                await confirmTwoFactor(code);
              } catch (error) {
                const lost = unanswered || answerLost(error);
                setUnanswered(lost);
                await reread();
                const read = client.getQueryState<typeof state.data>(STATE);
                // Confirming replaces the session, so a lost answer loses its cookie too.
                if (read?.data?.on || (lost && sessionEnded(read?.error))) return go(null);
                throw error;
              }
              turned(true, step.email);
              showCodes(step.email, step.backupCodes, false);
            }}
          />
        </>
      );
    if (step?.at === "codes")
      return (
        <>
          {!step.renewed && <StepTitle>{t("twoFactor.stepCodes")}</StepTitle>}
          <BackupCodes codes={step.backupCodes} email={step.email} onCodes={onCodes} onDone={() => go(null)} />
        </>
      );
    // A read that failed for another reason leaves what is shown, and an open dialog, alone.
    if (!state.data || sessionEnded(state.error)) return state.isError && <Failure error={state.error} unanswered={unanswered} />;
    const { on, email } = state.data;
    if (!on)
      return (
        <>
          <p className="text-[14px]">{t("twoFactor.off")}</p>
          <Button variant="outline" onClick={() => go({ at: "password", email })}>
            {t("twoFactor.turnOn")}
          </Button>
        </>
      );
    return (
      <>
        <p role={unanswered ? "alert" : undefined} className="text-[14px]">
          {t(unanswered ? "twoFactor.lost" : "twoFactor.on")}
        </p>
        <div className="flex flex-wrap gap-2">
          <PasswordDialog
            trigger={t("twoFactor.newCodes")}
            title={t("twoFactor.newTitle")}
            text={t("twoFactor.newText")}
            submit={t("twoFactor.getCodes")}
            submitting={t("twoFactor.gettingCodes")}
            cancel={t("common:actions.cancel")}
            onPassword={async (password) => {
              try {
                return await renewBackupCodes(password);
              } catch (error) {
                if (answerLost(error)) setUnanswered(true);
                throw error;
              }
            }}
            onDone={(codes) => showCodes(email, codes, true)}
          />
          <PasswordDialog
            trigger={t("twoFactor.turnOff")}
            title={t("twoFactor.offTitle")}
            text={t("twoFactor.offText")}
            submit={t("twoFactor.turnOff")}
            submitting={t("twoFactor.turningOff")}
            cancel={t("twoFactor.keepOn")}
            destructive
            onPassword={stopTwoFactor}
            onDone={() => {
              turned(false, email);
              setUnanswered(false);
              setSaid(t("twoFactor.turnedOff"));
            }}
            onClosed={() => title.current?.focus()}
            onLeftFailed={() => void reread()}
          />
        </div>
      </>
    );
  }

  return (
    <section aria-labelledby={id} className="min-w-0 space-y-3 pt-4">
      <h3 ref={title} id={id} tabIndex={-1} className="text-[13px] font-medium text-muted">
        {t("twoFactor.title")}
      </h3>
      <p role="status" className="text-[13px] text-muted empty:sr-only">
        {said}
      </p>
      {content()}
    </section>
  );
}

const StepTitle = ({ children }: { children: ReactNode }) => <h4 className="text-[14px] font-medium">{children}</h4>;

/** Why a call failed, with the way to sign in again once the session has ended. A full page load: the app still holds the person as signed in. */
function Failure({ error, id, unanswered }: { error: unknown; id?: string; unanswered?: boolean }) {
  const { t } = useTranslation(["auth", "shell"]);
  if (!sessionEnded(error)) return <FormError message={codeErrorMessage(t, error)} id={id} focus={!!id} />;
  return (
    <div className="space-y-1">
      <FormError message={t(unanswered ? "shell:twoFactor.lostEnded" : "error.sessionEnded")} id={id} focus={!!id} />
      <a
        href={`/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`}
        className="inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline"
      >
        {t("signIn.submit")}
      </a>
    </div>
  );
}

type Buttons = { submit: string; submitting: string; cancel: string; onCancel: () => void; destructive?: boolean };

/**
 * A step's form with one field: a refusal is said under it, tied to it and focused, and what was typed stays; `onSubmit` may also answer what
 * is wrong with it itself. While its call runs, neither button does anything. `children` goes between the hint and the field.
 */
function StepForm({
  label,
  hint,
  input,
  onSubmit,
  submit,
  submitting,
  cancel,
  onCancel,
  destructive,
  children,
}: Buttons & {
  label: string;
  hint?: string;
  input: React.ComponentProps<"input">;
  onSubmit: (value: string) => Promise<string | void>;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ cause: unknown } | string | null>(null);
  const id = useId();
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const value = new FormData(e.currentTarget).get("value") as string;
        setBusy(true);
        setError(null);
        try {
          setError((await onSubmit(value)) ?? null);
        } catch (cause) {
          setError({ cause });
        } finally {
          setBusy(false);
        }
      }}
    >
      {hint && (
        <p id={`${id}-hint`} className="text-[13px] text-muted">
          {hint}
        </p>
      )}
      {children}
      <label className="block text-[13px] font-medium text-muted">
        {label}
        <Input
          name="value"
          required
          // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the field just opened
          autoFocus
          aria-invalid={!!error}
          aria-describedby={[error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(" ") || undefined}
          className="mt-1.5"
          {...input}
        />
      </label>
      {typeof error === "string" ? <FormError message={error} id={`${id}-error`} focus /> : error && <Failure error={error.cause} id={`${id}-error`} />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" aria-disabled={busy} className="aria-disabled:opacity-50" onClick={() => !busy && onCancel()}>
          {cancel}
        </Button>
        <Button type="submit" variant={destructive ? "destructive" : "default"} aria-disabled={busy} className="aria-disabled:opacity-50">
          {busy ? submitting : submit}
        </Button>
      </div>
    </form>
  );
}

/** The person's password, sent with the change it allows. */
function PasswordStep({ onPassword, ...form }: Buttons & { hint?: string; onPassword: (password: string) => Promise<void> }) {
  const { t } = useTranslation("shell");
  return <StepForm {...form} label={t("password.current")} input={{ type: "password", autoComplete: "current-password" }} onSubmit={onPassword} />;
}

/**
 * A button whose dialog says what changes and asks for the password; `onDone` gets the answer, which takes the dialog away, then `onClosed`
 * places the focus. `onLeftFailed`: the dialog was left after a call that failed; it takes the button away, so `onClosed` follows too.
 */
function PasswordDialog<T>({
  trigger,
  title,
  text,
  onPassword,
  onDone,
  onClosed,
  onLeftFailed,
  ...buttons
}: Omit<Buttons, "onCancel"> & {
  trigger: string;
  title: string;
  text: string;
  onPassword: (password: string) => Promise<T>;
  onDone: (answer: T) => void;
  onClosed?: () => void;
  onLeftFailed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const running = useRef(false);
  const failed = useRef(false);
  const done = useRef(false);
  const change = (next: boolean) => {
    if (running.current) return;
    setOpen(next);
    if (next || !failed.current || !onLeftFailed) return;
    done.current = true;
    onLeftFailed();
  };
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        <Button variant="outline">{trigger}</Button>
      </DialogTrigger>
      <DialogContent
        onCloseAutoFocus={(event) => {
          // Cancelled, the focus goes back to the button.
          if (!done.current) return;
          event.preventDefault();
          onClosed?.();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{text}</DialogDescription>
        <PasswordStep
          {...buttons}
          onCancel={() => change(false)}
          onPassword={async (password) => {
            running.current = true;
            try {
              const answer = await onPassword(password);
              done.current = true;
              onDone(answer);
            } catch (error) {
              failed.current = true;
              throw error;
            } finally {
              running.current = false;
            }
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function ScanStep({ totpURI, onCode, onCancel }: { totpURI: string; onCode: (code: string) => Promise<void>; onCancel: () => void }) {
  const { t } = useTranslation(["shell", "common"]);
  const key = useRef<HTMLParagraphElement>(null);
  const secret = new URL(totpURI).searchParams.get("secret")!;
  return (
    <StepForm
      label={t("twoFactor.code")}
      hint={t("twoFactor.scan")}
      input={{ inputMode: "numeric", autoComplete: "one-time-code", required: false }}
      onSubmit={async (code) => (/^\d{6}$/.test(bareCode(code)) ? onCode(code) : t("twoFactor.shortCode"))}
      submit={t("twoFactor.turnOn")}
      submitting={t("twoFactor.checkingCode")}
      cancel={t("common:actions.cancel")}
      onCancel={onCancel}
    >
      {/* A phone can't scan its own screen. */}
      <Button asChild variant="outline" className="w-full sm:hidden">
        <a href={totpURI}>{t("twoFactor.openApp")}</a>
      </Button>
      <QrCode text={totpURI} label={t("twoFactor.qr")} />
      <p ref={key} className="text-center font-mono text-[13px]">
        {secret.match(/.{1,4}/g)!.join(" ")}
      </p>
      <p className="text-center text-[13px] text-muted">{t("twoFactor.key")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <CopyButton value={secret} shown={key}>
          {t("twoFactor.copyKey")}
        </CopyButton>
      </div>
    </StepForm>
  );
}

/** Black on white in dark mode too, with the four-module margin the standard asks for: some apps read no other. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { size, data } = encode(text, { border: 4 });
  const dark = data.flatMap((row, y) => row.flatMap((on, x) => (on ? `M${x} ${y}h1v1h-1z` : []))).join("");
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="mx-auto size-52 max-w-full rounded-xl bg-white">
      <path d={dark} fill="black" />
    </svg>
  );
}

function BackupCodes({ codes, email, onCodes, onDone }: { codes: string[]; email: string; onCodes?: (shown: boolean) => void; onDone: () => void }) {
  const { t } = useTranslation("shell");
  const format = useFormat();
  const list = useRef<HTMLUListElement>(null);
  const text = codes.join("\n");
  useEffect(() => {
    onCodes?.(true);
    return () => onCodes?.(false);
  }, [onCodes]);
  // Closing or reloading the tab loses the codes too: the browser asks first, in its own words.
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, []);
  // From a blob, not a `data:` link: the browser's history keeps a download's address.
  const download = () => {
    const file = `${t("twoFactor.file", { email, date: format.date(new Date()) })}\n\n${text}\n`;
    const url = URL.createObjectURL(new Blob([file], { type: "text/plain;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: "dispand-backup-codes.txt" }).click();
    // Not at once: a browser may read it after the click returns.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <>
      <h4 ref={focusOnMount} tabIndex={-1} className="text-[14px] font-medium">
        {t("twoFactor.codesTitle")}
      </h4>
      <p className="text-[14px]">{t("twoFactor.codesText")}</p>
      <ul ref={list} aria-label={t("twoFactor.codes")} className="space-y-1 rounded-xl bg-bg p-3 font-mono text-[14px] whitespace-nowrap">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <CopyButton value={text} shown={list}>
          {t("twoFactor.copy")}
        </CopyButton>
        <Button variant="outline" onClick={download}>
          {t("twoFactor.download")}
        </Button>
        <Button onClick={onDone}>{t("twoFactor.saved")}</Button>
      </div>
    </>
  );
}

/** Copies `value`; where the clipboard is unavailable, selects it where it is `shown`. */
function CopyButton({ value, shown, children }: { value: string; shown: RefObject<HTMLElement | null>; children: ReactNode }) {
  const { t } = useTranslation(["shell", "chat"]);
  const [state, setState] = useState<"copied" | "failed" | null>(null);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setState("copied");
          } catch {
            window.getSelection()?.selectAllChildren(shown.current!);
            setState("failed");
          }
        }}
      >
        {children}
      </Button>
      <span role="status" className="self-center text-[13px] text-muted empty:hidden">
        {state === "copied" && t("chat:copied")}
      </span>
      <FormError message={state === "failed" ? t("twoFactor.selected") : null} />
    </>
  );
}
