import { type AriaAttributes, cloneElement, isValidElement, type ReactNode, useId, useState } from "react";
import { Check as Copied, Copy } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The CLIs a CLI harness runs, by kind, as their makers name them. */
export const cliLabels = { "claude-code": "Claude Code", codex: "Codex" } as const;

/** The provider whose key a container runner lacks for this CLI: its workers use that key, never a sign-in made in the container. */
export function missingKey(kind: keyof typeof cliLabels, clis: { sandboxed?: boolean; modelKeys?: string[] }) {
  const provider = kind === "codex" ? "openai" : "anthropic";
  return clis.sandboxed && !clis.modelKeys?.includes(provider) ? provider : undefined;
}

/** A stable callback ref so a linked row receives focus once, when it appears. */
export const focusOnMount = (element: HTMLElement | null) => element?.focus();

/** Row padding and spacing group each settings list. */
export function List({ children }: { children: ReactNode }) {
  return (
    <ul data-focus-inset className="space-y-1 [&>li]:rounded-2xl [&>li:nth-child(odd)]:bg-row [&>li>a]:rounded-2xl">
      {children}
    </ul>
  );
}

/** Outline drawings for empty pages. Inline, so they follow the app's theme in every browser (an <img> follows the system's). */
const illustrations = {
  inbox: "M22 28V12h36L40 25.5 30 18M58 19v9M15 34h15l6 6h8l6-6h15v14a4 4 0 0 1-4 4H19a4 4 0 0 1-4-4Z",
  memory: "M22 14h41L47 26H22a6 6 0 0 1 0-12ZM16 32a6 6 0 0 0 6 6h25l16-12M16 44a6 6 0 0 0 6 6h25l16-12",
  pages: "M38 10H24a4 4 0 0 0-4 4v36a4 4 0 0 0 4 4h32a4 4 0 0 0 4-4V28M44 10v12h16ZM30 32h20M30 41h13",
};

export function Empty({
  title,
  text,
  children,
  illustration,
}: {
  title: string;
  text: string;
  children?: ReactNode;
  illustration?: keyof typeof illustrations;
}) {
  return (
    <div className={cn("grid place-items-center rounded-2xl bg-surface px-6 text-center shadow-card", illustration ? "py-8 sm:py-10" : "py-16")}>
      {illustration && (
        <svg
          aria-hidden
          data-illustration={illustration}
          viewBox="0 0 80 64"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="pointer-events-none mb-3 h-auto w-16 text-[light-dark(#2c3044,#ececf6)] sm:w-20"
        >
          <path d={illustrations[illustration]} />
        </svg>
      )}
      <p className="text-[17px] font-medium">{title}</p>
      <p className={cn("mt-1 max-w-sm text-[14px] text-muted", children && "mb-5")}>{text}</p>
      {children}
    </div>
  );
}

export function StatusDot({ status }: { status: "online" | "offline" | "outdated" }) {
  const { t } = useTranslation("settings");
  return (
    <span className="inline-flex items-center gap-1.5 text-[13px] text-muted">
      <span aria-hidden className={cn("size-2 rounded-full", status === "online" ? "bg-success" : status === "outdated" ? "bg-danger" : "bg-faint")} />
      {t(`status.${status}`)}
    </span>
  );
}

/** Where each kind of runner setup says how it updates. */
const UPDATE_DOCS = "https://github.com/polystartup/dispand/blob/main/deploy/README.md#runner-protocol-changes";

/** A command to run on a runner's machine. */
function Command({ label, children }: { label: string; children: string }) {
  return (
    <pre aria-label={label} className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-line bg-bg p-3 font-mono text-[12.5px]">
      {children}
    </pre>
  );
}

/**
 * For each runner refused for another protocol (older than this Dispand, or ahead of it): what
 * to run on its machine. A container runner runs the image built from this Dispand's commit; a
 * runner installed with install.sh updates with it; one that may be either gets both.
 */
export function OutdatedRunners({
  runners,
}: {
  runners: {
    id: string;
    name: string;
    status: string;
    ahead?: boolean;
    imageUpdate?: { image: string; compose: string; vm: string };
    updateCommand?: string;
    runnerUpdate?: string;
  }[];
}) {
  const { t } = useTranslation("settings");
  return runners
    .filter((r) => r.status === "outdated" && !["available", "updating", "current"].includes(r.runnerUpdate ?? ""))
    .map((r) => (
      <section key={r.id} role="status" className="mb-4 space-y-2 rounded-xl bg-stripe p-4">
        <p className="text-[14px]">{t(r.ahead ? "outdatedRunner.ahead" : "outdatedRunner.text", { name: r.name })}</p>
        {r.imageUpdate && (
          <>
            <p className="text-[14px]">
              <Trans
                t={t}
                i18nKey={r.updateCommand ? "outdatedRunner.imageIfContainer" : "outdatedRunner.image"}
                values={{ image: r.imageUpdate.image }}
                components={[<code className="break-all font-mono text-[12.5px]" />]}
              />
            </p>
            <p className="text-[13px] text-muted">{t("outdatedRunner.compose")}</p>
            <Command label={t("outdatedRunner.composeCommand", { name: r.name })}>{r.imageUpdate.compose}</Command>
            <p className="text-[13px] text-muted">{t("outdatedRunner.vm")}</p>
            <Command label={t("outdatedRunner.vmCommand", { name: r.name })}>{r.imageUpdate.vm}</Command>
            <p className="text-[13px]">
              <a href={UPDATE_DOCS} target="_blank" rel="noreferrer" className="underline">
                {t("outdatedRunner.others")}
              </a>
            </p>
          </>
        )}
        {r.updateCommand && (
          <>
            <p className="text-[14px]">{t("outdatedRunner.bare")}</p>
            <Command label={t("outdatedRunner.command", { name: r.name })}>{r.updateCommand}</Command>
          </>
        )}
      </section>
    ));
}

/** A value to copy (a command, a code), with its copy button, as a group its visible label names. */
export function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation("harnesses");
  const id = useId();
  const [state, setState] = useState<"copied" | "failed" | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
      setTimeout(() => setState(null), 2000);
    } catch {
      setState("failed");
    }
  }
  return (
    <div className="space-y-1">
      <p id={id} className="text-[13px] font-medium text-muted">
        {label}
      </p>
      <div role="group" aria-labelledby={id} className="relative">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-xl border border-line bg-bg p-3 pr-12 font-mono text-[12.5px] leading-relaxed">
          {value}
        </pre>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`${t("subscription.copy")} ${label}`}
          className="absolute right-2 top-2"
          onClick={() => void copy()}
        >
          {state === "copied" ? <Copied /> : <Copy />}
        </Button>
      </div>
      {state === "failed" && (
        <p role="alert" className="text-[13px] text-danger">
          {t("subscription.copyFailed")}
        </p>
      )}
    </div>
  );
}
/** How a runner runs its own commands: the container runner in its container, the bare install as itself. */
export type RunnerKind = "container" | "bare" | "unknown";

/**
 * A `dispand-runner` command to run on a runner's machine, the way its kind runs it: in the
 * container every setup target names `dispand-runner`, on the bare install as it is, and both
 * ways for a runner of unknown kind.
 */
export function RunnerCommand({ kind, command, label }: { kind: RunnerKind; command: string; label: string }) {
  const { t } = useTranslation("settings");
  const container = `sudo docker exec -it dispand-runner dispand-runner ${command}`;
  const bare = `dispand-runner ${command}`;
  if (kind === "bare") return <CopyField label={label} value={bare} />;
  return (
    <div className="space-y-2">
      {kind === "unknown" && <p className="text-[13px] text-muted">{t("runnerCommand.container")}</p>}
      <CopyField label={label} value={container} />
      <p className="text-[12.5px] text-muted">
        <Trans t={t} i18nKey="runnerCommand.compose" components={[<code className="font-mono" />]} />
      </p>
      {kind === "unknown" && (
        <>
          <p className="text-[13px] text-muted">{t("runnerCommand.bare")}</p>
          <CopyField label={`${label} (install.sh)`} value={bare} />
        </>
      )}
    </div>
  );
}

type ControlProps = AriaAttributes & { id?: string; children?: ReactNode };

/** `node` with the element whose id is `id`, at any depth, given `aria`; its own description is kept. */
function withAria(node: ReactNode, id: string, aria: AriaAttributes): ReactNode {
  if (Array.isArray(node)) return node.map((child: ReactNode) => withAria(child, id, aria));
  if (!isValidElement<ControlProps>(node)) return node;
  const { props } = node;
  if (props.id === id)
    return cloneElement(node, { ...aria, "aria-describedby": [props["aria-describedby"], aria["aria-describedby"]].filter(Boolean).join(" ") || undefined });
  if (props.children === undefined) return node;
  // Spread, so children written side by side aren't read as a list that lacks keys.
  const children = Array.isArray(props.children) ? (props.children as ReactNode[]) : [props.children];
  return cloneElement(node, undefined, ...children.map((child) => withAria(child, id, aria)));
}

/**
 * A labelled control: the element in `children` whose id is `htmlFor` is described by the error and
 * the hint, and invalid while there is an error. A component of ours given that id passes both on.
 */
export function FormField({ label, htmlFor, hint, error, children }: { label: string; htmlFor: string; hint?: string; error?: string; children: ReactNode }) {
  const id = useId();
  const describedBy = [error && `${id}error`, hint && `${id}hint`].filter(Boolean).join(" ");
  // Always in a fragment, so a control keeps its place (and the focus) as the error comes and goes.
  const control = <>{children}</>;
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1.5 block text-[13px] font-medium text-muted">
        {label}
      </label>
      {describedBy ? withAria(control, htmlFor, { "aria-describedby": describedBy, ...(error && { "aria-invalid": true }) }) : control}
      {error && (
        <p id={`${id}error`} role="alert" className="mt-1.5 text-[13px] text-danger [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      {hint && (
        <p id={`${id}hint`} className="mt-1.5 text-[12px] text-faint">
          {hint}
        </p>
      )}
    </div>
  );
}

/** A banner with a call to action, for what to do next. */
export function NextStep({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="status" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-5 py-4 shadow-card">
      <p className="text-[15px] font-medium">{title}</p>
      {children}
    </div>
  );
}

/**
 * Room for one banner (NextStep's height), kept even while it is empty: banners that come and
 * go with each save don't move the content below them.
 */
export function BannerSlot({ children }: { children?: ReactNode }) {
  // Reserve the 44px action and vertical padding, plus the title and row gap when stacked.
  return <div className="mb-6 min-h-28 sm:min-h-19 [&>*]:mb-0">{children}</div>;
}

export const box = "mt-1 size-4 accent-[var(--color-accent)]";

export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h3 id={id} tabIndex={-1} className="text-[13px] font-medium text-muted">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** A set with `name` toggled. */
export function toggled(set: Set<string>, name: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(name)) next.add(name);
  return next;
}

export function Check({
  checked,
  onChange,
  label,
  detail,
  mono,
  disabled,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  detail: string;
  mono?: boolean;
  disabled?: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 transition hover:bg-hover">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} className={box} />
      <span className="min-w-0">
        <span className={`block text-[13px] font-medium ${mono ? "font-mono" : ""}`}>{label}</span>
        <span className="line-clamp-2 block text-[13px] text-muted [overflow-wrap:anywhere]">{detail}</span>
      </span>
    </label>
  );
}
