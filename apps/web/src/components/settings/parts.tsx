import { type AriaAttributes, cloneElement, isValidElement, type ReactNode, useId } from "react";
import { Trans, useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

/** The shared look of a settings list: one rounded card of rows. */
export function List({ children }: { children: ReactNode }) {
  return (
    <ul data-focus-inset className="divide-y divide-line overflow-hidden rounded-2xl bg-surface shadow-card">
      {children}
    </ul>
  );
}

export function Empty({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <div className="grid place-items-center rounded-2xl bg-surface px-6 py-16 text-center shadow-card">
      <p className="text-[17px] font-medium">{title}</p>
      <p className="mb-5 mt-1 max-w-sm text-[14px] text-muted">{text}</p>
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
      <section key={r.id} role="status" className="mb-4 space-y-2 rounded-xl border border-line p-4">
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
        <p id={`${id}error`} role="alert" className="mt-1.5 text-[13px] text-danger">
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
      <h3 id={id} className="text-[13px] font-medium text-muted">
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
