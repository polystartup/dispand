import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { api } from "../../lib/api.ts";
import { cliLabels } from "./parts.tsx";

type Yielded<T> = T extends AsyncIterable<infer R> ? R : never;
export type Review = Extract<Yielded<Awaited<ReturnType<typeof api.organization.importReview>>>, { ok: true }>;
export type Done = Extract<Yielded<Awaited<ReturnType<typeof api.organization.importRun>>>, { ok: true }>;
type Listed<T> = { listed: T[]; more: number };

/** Each control full width on a phone, stacked, the main one first. */
export const control = "w-full sm:w-auto";
export const actions = "flex flex-col gap-2 sm:flex-row";

const SHOWN = 5;
/** A list that shows its first five, then all the server named once asked, and says how many more there are. */
export function LongList<T>({ of: { listed, more }, item, labelledBy }: { of: Listed<T>; item: (one: T) => ReactNode; labelledBy?: string }) {
  const { t } = useTranslation("settings");
  const [all, setAll] = useState(false);
  const next = useRef<HTMLLIElement>(null);
  // The button is gone: the focus goes on to what it showed.
  useEffect(() => {
    if (all) next.current?.focus();
  }, [all]);
  const shown = all ? listed : listed.slice(0, SHOWN);
  const left = listed.length - shown.length + more;
  return (
    <>
      <ul aria-labelledby={labelledBy} className="list-disc space-y-2 pl-5 text-[14px] wrap-anywhere">
        {shown.map((one, i) => (
          <li key={i} ref={i === SHOWN ? next : undefined} tabIndex={i === SHOWN ? -1 : undefined} className="outline-none">
            {item(one)}
          </li>
        ))}
        {left > 0 && shown.length === listed.length && <li>{t("transfer.more", { count: left })}</li>}
      </ul>
      {shown.length < listed.length && (
        <Button type="button" variant="link" className="px-0" onClick={() => setAll(true)}>
          {t("transfer.more", { count: left })}
        </Button>
      )}
    </>
  );
}

/** Copies `value`, and says so. `hidden`: it isn't on the page, which then shows it when the browser couldn't copy it. */
export function CopyValue({ value, label, named, hidden }: { value: string; label: string; named: string; hidden?: boolean }) {
  const { t } = useTranslation("settings");
  const [state, setState] = useState<"copied" | "failed">();
  return (
    <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={control}
        aria-label={named}
        onClick={() =>
          void navigator.clipboard.writeText(value).then(
            () => setState("copied"),
            () => setState("failed"),
          )
        }
      >
        {label}
      </Button>
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {state && t(`transfer.copy.${state}`)}
      </p>
      {hidden && state === "failed" && <code className="w-full font-mono text-[12.5px] break-all">{value}</code>}
    </div>
  );
}

/** What to run on a runner's machine for it to reconnect here, until it is `connected`. */
export function RunnerToRun({ runner: { name, command }, connected }: { runner: Review["runners"]["listed"][number]; connected?: boolean }) {
  const { t } = useTranslation("settings");
  if (connected) return t("transfer.runner.connected", { runner: name });
  if (command === null) return t("transfer.runner.noAddress", { runner: name });
  return (
    <>
      {t("transfer.runner.command", { runner: name })}
      <pre className="mt-1.5 rounded-xl border border-line bg-bg p-3 font-mono text-[12.5px] leading-relaxed break-all whitespace-pre-wrap">{command}</pre>
      <CopyValue value={command} label={t("transfer.runner.copy")} named={t("transfer.runner.copyNamed", { runner: name })} />
    </>
  );
}

/** The tools and apps to sign in to again, in one list. */
export function useSignIns() {
  const { t } = useTranslation("settings");
  return ({ tools, apps, people, subscriptions }: Review["signInAgain"] & Partial<Done["signInAgain"]>): Listed<string> => ({
    listed: [
      ...tools.listed.map((name) => t("transfer.signIn.tool", { name })),
      ...apps.listed.map((name) => t("transfer.signIn.app", { name })),
      ...(people?.listed ?? []).map((one) => t("transfer.signIn.person", one)),
      ...(subscriptions?.listed ?? []).map(({ person, harness }) => t("transfer.signIn.subscription", { person, cli: cliLabels[harness] })),
    ],
    more: tools.more + apps.more + (people?.more ?? 0) + (subscriptions?.more ?? 0),
  });
}
