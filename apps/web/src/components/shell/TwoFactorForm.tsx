import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { codeErrorMessage, confirmTwoFactor, renewBackupCodes, startTwoFactor, stopTwoFactor, twoFactorState } from "../../lib/auth-call.ts";
import { FormError } from "../auth/AuthCard.tsx";
import { focusOnMount } from "../settings/parts.tsx";

const STATE = ["two-factor"];

type Action = "on" | "off" | "codes";
type Step =
  { at: "password"; action: Action } | { at: "scan"; totpURI: string; backupCodes: string[] } | { at: "codes"; backupCodes: string[]; renewed: boolean };

/** Two-factor sign-in, in Your profile: its state, and the steps that turn it on or off or make new backup codes. The secret and the codes live only in the open step. */
export function TwoFactorForm() {
  const { t } = useTranslation("shell");
  const { t: authText } = useTranslation("auth");
  const client = useQueryClient();
  const state = useQuery({ queryKey: STATE, queryFn: async () => (await twoFactorState()).on, gcTime: 0 });
  const [step, setStep] = useState<Step | null>(null);
  // Once a step has been opened, the focus comes back to the state line.
  const [left, setLeft] = useState(false);
  const id = useId();
  const close = () => {
    setStep(null);
    setLeft(true);
  };
  const turned = (on: boolean) => client.setQueryData(STATE, on);
  const ask = (action: Action) => setStep({ at: "password", action });

  function content() {
    if (step?.at === "password")
      return (
        <PasswordStep
          confirm={step.action === "off"}
          onCancel={close}
          onPassword={async (password) => {
            if (step.action === "on") setStep({ at: "scan", ...(await startTwoFactor(password)) });
            else if (step.action === "codes") setStep({ at: "codes", backupCodes: await renewBackupCodes(password), renewed: true });
            else {
              await stopTwoFactor(password);
              turned(false);
              close();
            }
          }}
        />
      );
    if (step?.at === "scan")
      return (
        <ScanStep
          totpURI={step.totpURI}
          onCancel={close}
          onCode={async (code) => {
            await confirmTwoFactor(code);
            turned(true);
            setStep({ at: "codes", backupCodes: step.backupCodes, renewed: false });
          }}
        />
      );
    if (step?.at === "codes") return <BackupCodes codes={step.backupCodes} renewed={step.renewed} onDone={close} />;
    if (state.isError) return <FormError message={codeErrorMessage(authText, state.error)} />;
    if (state.data === undefined) return null;
    return (
      <>
        <p ref={left ? focusOnMount : undefined} tabIndex={-1} className="text-[14px]">
          {t(state.data ? "twoFactor.on" : "twoFactor.off")}
        </p>
        <div className="flex flex-wrap gap-2">
          {state.data ? (
            <>
              <Button variant="outline" onClick={() => ask("codes")}>
                {t("twoFactor.newCodes")}
              </Button>
              <Button variant="outline" onClick={() => ask("off")}>
                {t("twoFactor.turnOff")}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={() => ask("on")}>
              {t("twoFactor.turnOn")}
            </Button>
          )}
        </div>
      </>
    );
  }

  return (
    <section aria-labelledby={id} className="min-w-0 space-y-3 pt-4">
      <h3 id={id} className="text-[13px] font-medium text-muted">
        {t("twoFactor.title")}
      </h3>
      {content()}
    </section>
  );
}

/** A step's form with one field: a refusal is said under it, tied to it and focused, and what was typed stays. `children` goes above the field. */
function StepForm({
  label,
  hint,
  input,
  onSubmit,
  actions,
  children,
}: {
  label: string;
  hint: string;
  input: React.ComponentProps<"input">;
  onSubmit: (value: string) => Promise<void>;
  actions: (busy: boolean) => ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation("auth");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const value = new FormData(e.currentTarget).get("value") as string;
        setBusy(true);
        setError(null);
        try {
          await onSubmit(value);
        } catch (err) {
          setError(codeErrorMessage(t, err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {children}
      <label className="block text-[13px] font-medium text-muted">
        {label}
        <Input
          name="value"
          required
          // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the field just opened
          autoFocus
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
          className="mt-1.5"
          {...input}
        />
      </label>
      <p id={`${id}-hint`} className="text-[13px] text-muted">
        {hint}
      </p>
      <FormError message={error} id={`${id}-error`} focus />
      <div className="flex flex-wrap justify-end gap-2">{actions(busy)}</div>
    </form>
  );
}

/** The person's password, sent with the change it allows; `confirm`: asked once more before it turns two-factor off. */
function PasswordStep({ confirm, onPassword, onCancel }: { confirm: boolean; onPassword: (password: string) => Promise<void>; onCancel: () => void }) {
  const { t } = useTranslation(["shell", "common"]);
  const [asking, setAsking] = useState(false);
  return (
    <StepForm
      label={t("password.current")}
      hint={t("twoFactor.password")}
      input={{ type: "password", autoComplete: "current-password", readOnly: asking }}
      onSubmit={async (password) => {
        if (confirm && !asking) return setAsking(true);
        // A refused password is typed again: only the server can check it, with the change.
        setAsking(false);
        await onPassword(password);
      }}
      actions={(busy) => (
        <>
          {asking && (
            <p ref={focusOnMount} tabIndex={-1} className="basis-full text-[14px]">
              {t("twoFactor.offConfirm")}
            </p>
          )}
          <Button type="button" variant="outline" onClick={onCancel}>
            {t("common:actions.cancel")}
          </Button>
          <SaveButton pending={busy} variant={asking ? "destructive" : "default"}>
            {t(asking ? "twoFactor.turnOff" : "twoFactor.continue")}
          </SaveButton>
        </>
      )}
    />
  );
}

function ScanStep({ totpURI, onCode, onCancel }: { totpURI: string; onCode: (code: string) => Promise<void>; onCancel: () => void }) {
  const { t } = useTranslation(["shell", "common"]);
  const secret = new URL(totpURI).searchParams.get("secret")!;
  return (
    <StepForm
      label={t("twoFactor.code")}
      hint={t("twoFactor.codeHint")}
      input={{ inputMode: "numeric", autoComplete: "one-time-code" }}
      onSubmit={onCode}
      actions={(busy) => (
        <>
          <Button type="button" variant="outline" onClick={onCancel}>
            {t("common:actions.cancel")}
          </Button>
          <SaveButton pending={busy}>{t("twoFactor.confirm")}</SaveButton>
        </>
      )}
    >
      <QrCode text={totpURI} label={t("twoFactor.qr")} />
      <p className="break-all text-center font-mono text-[13px]">{secret}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <CopyButton value={secret}>{t("twoFactor.copyKey")}</CopyButton>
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

function BackupCodes({ codes, renewed, onDone }: { codes: string[]; renewed: boolean; onDone: () => void }) {
  const { t } = useTranslation("shell");
  const text = codes.join("\n");
  return (
    <>
      <p ref={focusOnMount} tabIndex={-1} className="text-[14px]">
        {renewed && `${t("twoFactor.oldCodes")} `}
        {t("twoFactor.codesText")}
      </p>
      <ul aria-label={t("twoFactor.codes")} className="grid gap-1 rounded-xl bg-bg p-3 font-mono text-[14px] sm:grid-cols-2">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <CopyButton value={text}>{t("twoFactor.copy")}</CopyButton>
        <Button asChild variant="outline">
          <a href={`data:text/plain;charset=utf-8,${encodeURIComponent(`${text}\n`)}`} download="dispand-backup-codes.txt">
            {t("twoFactor.download")}
          </a>
        </Button>
        <Button onClick={onDone}>{t("twoFactor.saved")}</Button>
      </div>
    </>
  );
}

function CopyButton({ value, children }: { value: string; children: ReactNode }) {
  const { t } = useTranslation(["chat", "harnesses"]);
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
            setState("failed");
          }
        }}
      >
        {children}
      </Button>
      <span role="status" className="self-center text-[13px] text-muted empty:hidden">
        {state === "copied" && t("copied")}
      </span>
      <FormError message={state === "failed" ? t("harnesses:subscription.copyFailed") : null} />
    </>
  );
}
