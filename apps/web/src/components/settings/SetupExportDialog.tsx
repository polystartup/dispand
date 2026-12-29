import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { type SetupExport, type SetupText, textsOf } from "./setup-texts.ts";
import { useCan } from "../../lib/can.ts";

type Kind = SetupExport["items"][number]["kind"];
const KINDS: Kind[] = ["table", "tool", "agent", "trigger", "workflow"];
/** The kind of each key of a draft whose items the dialog ticks. */
const DRAFT_KEY: Record<string, Kind> = { tables: "table", tools: "tool", agents: "agent", triggers: "trigger", workflows: "workflow" };

/** A draft's business name, at most. */
const MAX_BUSINESS = 100;

/** What stays behind and has a line on what to do in the other workspace. */
const HINTED = [
  ...(["renamedTools", "renamedTriggers", "permissions", "addresses", "urlTools", "plugins", "skills", "remake", "rowConditions", "rowRefs"] as const),
  ...(["nameField", "managersOnly", "consults", "escalations", "models", "workspaceKeys", "workspaceSettings"] as const),
];

/** A file name from the business name: characters unsafe in file names replaced. */
export const fileNameOf = (business: string) => `${business.replace(/[\\/:*?"<>|]/g, "_").trim() || "setup"}.dispand-setup.json`;

export function SetupExportDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation("plugins");
  const workspace = useWorkspaces().current;
  const plugins = useQuery(orpc.plugins.list.queryOptions());
  // Until the plugins are read, the business name isn't known: the dialog waits for them.
  if (!plugins.data) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogTitle>{t("export.title")}</DialogTitle>
          <DialogDescription>{plugins.error ? t("export.readFailed") : t("export.reading")}</DialogDescription>
        </DialogContent>
      </Dialog>
    );
  }
  const generated = plugins.data.find((p) => p.name.startsWith("Generated: "))?.name.slice("Generated: ".length);
  // As long as a draft's business name may be, and never half a character.
  const initial = (generated || workspace?.name || "").slice(0, MAX_BUSINESS).replace(/[\uD800-\uDBFF]$/, "");
  return <ExportForm initial={initial} onClose={onClose} onDone={onDone} />;
}

/** One kind's items, each a checkbox, with what the reader refused under the ticked ones. */
function Group({
  kind,
  items,
  unticked,
  settled,
  problemsAt,
  toggle,
}: {
  kind: Kind;
  items: SetupExport["items"];
  unticked: ReadonlySet<string>;
  /** Whether `items` is what the ticks on screen give. */
  settled: boolean;
  problemsAt: Map<string, string[]>;
  toggle: (id: string) => void;
}) {
  const { t } = useTranslation("plugins");
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-[14px] font-medium">{t(`export.kinds.${kind}`)}</legend>
      {items.map((item) => {
        // Ticked, but used by nothing that goes: it stays, as the server has it.
        const unused = item.kind === "tool" && settled && !unticked.has(item.id) && !item.picked;
        const on = !unticked.has(item.id) && !unused;
        const problems = on ? (problemsAt.get(item.id) ?? []) : [];
        return (
          <div key={item.id}>
            <label className="flex min-h-11 items-center gap-2 text-[14px]">
              <input
                type="checkbox"
                checked={on}
                disabled={unused}
                aria-describedby={problems.length || unused ? `problem-${item.id}` : undefined}
                onChange={() => toggle(item.id)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {item.name}
                {item.url && <span className="ml-2 text-[13px] text-muted">{item.url}</span>}
              </span>
            </label>
            {unused && (
              <p id={`problem-${item.id}`} className="ml-6 text-[13px] text-muted">
                {t("export.unused")}
              </p>
            )}
            {problems.length > 0 && (
              <p id={`problem-${item.id}`} className="ml-6 text-[13px] text-danger">
                {problems.join(" ")}
              </p>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

/** One text that goes out, whole, with a warning when it looks like a key or names a row. */
function OutgoingText({ text: x, flag }: { text: SetupText; flag: SetupExport["flags"][number]["kind"] | undefined }) {
  const { t } = useTranslation("plugins");
  const short = x.text.length < 80 && !x.text.includes("\n");
  return (
    <div className={flag ? "rounded-xl bg-warning/15 p-2" : "p-2"} data-flagged={flag}>
      <label htmlFor={`text-${x.path}`} className="text-[13px] font-medium [overflow-wrap:anywhere]">
        {x.label}
      </label>
      <textarea
        id={`text-${x.path}`}
        readOnly
        value={x.text}
        rows={short ? 1 : Math.min(8, x.text.split("\n").length + 1)}
        className="mt-1 w-full rounded-xl border border-input bg-surface p-2 font-mono text-[13px]"
      />
      {flag && <p className="text-[13px] font-medium text-danger">{t(flag === "row" ? "export.flagRow" : "export.flag")}</p>}
    </div>
  );
}

/** Every text that goes out, under the item it is of; the ids the app made, folded. */
function Texts({ result }: { result: SetupExport }) {
  const { t } = useTranslation("plugins");
  const flags = new Map(result.flags.map((f) => [f.path, f.kind]));
  // A key with no words of its own shows as the file has it.
  const word = (key: string) => t(`export.path.${key}` as never, { defaultValue: key }) as string;
  const texts = textsOf(result.draft, new Set(flags.keys()), word);
  return (
    <section aria-labelledby="export-texts" className="space-y-2">
      <h3 id="export-texts" className="text-[14px] font-medium">
        {t("export.texts")}
      </h3>
      {[...new Set(texts.map((x) => x.of))].map((of) => {
        const all = texts.filter((x) => x.of === of);
        const [key, index] = of.split(".");
        const item = (result.draft as unknown as Record<string, { name?: string; title?: string }[]>)[key!]?.[Number(index)];
        const ids = all.filter((x) => x.id);
        return (
          <section key={of} aria-label={item?.name ?? item?.title ?? word(key!)} className="border-t border-border pt-2">
            <h4 className="px-2 text-[13px] text-muted [overflow-wrap:anywhere]">{item?.name ?? item?.title ?? word(key!)}</h4>
            {all
              .filter((x) => !x.id)
              .map((x) => (
                <OutgoingText key={x.path} text={x} flag={flags.get(x.path)} />
              ))}
            {ids.length > 0 && (
              <details className="px-2 text-[13px] text-muted">
                <summary className="cursor-pointer">{t("export.ids")}</summary>
                <ul>
                  {ids.map((x) => (
                    <li key={x.path} className="[overflow-wrap:anywhere]">
                      {x.label} <code>{x.text}</code>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
        );
      })}
    </section>
  );
}

/** What stays behind, each kind by name with what to do there. */
function LeftBehind({ result }: { result: SetupExport }) {
  const { t } = useTranslation("plugins");
  if (result.leftBehind.length === 0) return null;
  return (
    <section aria-labelledby="export-left" className="space-y-1">
      <h3 id="export-left" className="text-[14px] font-medium">
        {t("export.leftBehind")}
      </h3>
      <ul className="text-[13px] text-muted">
        {result.leftBehind.map((l) => {
          const hint = HINTED.find((kind) => kind === l.kind);
          const kind = t(`export.leftKinds.${l.kind}`);
          const names = l.kind === "workspaceSettings" ? l.names.map((name) => t(`export.settings.${name}` as never) as string) : l.names;
          return (
            <li key={l.kind} className="[overflow-wrap:anywhere]">
              {l.kind === "permissions" ? kind : t("export.left", { kind, names: names.join(", ") })}
              {l.kind === "permissions" && (
                <ul className="list-disc pl-5">
                  {result.loosened.map((x) => (
                    <li key={JSON.stringify(x)}>
                      {t(`export.loosened.${x.for === "agent" ? x.was : x.for}`, { action: x.action, tool: x.tool, agent: x.agent })}
                    </li>
                  ))}
                </ul>
              )}
              {hint && <p>{t(`export.leftHints.${hint}`)}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What a person read before they download: the file's own business name aside, all of it. */
const shownOf = ({ draft, problems, limits, flags }: SetupExport) => JSON.stringify([{ ...draft, business: "" }, problems, limits, flags]);

function ExportForm({ initial, onClose, onDone }: { initial: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation("plugins");
  const [business, setBusiness] = useState(initial);
  // What is read is named by the first name: the file's own name is the field's, at download.
  const [seed] = useState(initial);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  // The latest read that came: its items are those the ticks are of, and it stays on screen when the next read fails.
  const [last, setLast] = useState<SetupExport | null>(null);
  const pick = unticked.size ? { pick: (last?.items ?? []).map((i) => i.id).filter((id) => !unticked.has(id)) } : {};
  const query = orpc.plugins.exportSetup.queryOptions({ input: { business: seed, ...pick } });
  const queryClient = useQueryClient();
  const read = useQuery({
    ...query,
    placeholderData: keepPreviousData,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (read.data && read.data !== last) setLast(read.data);
  const result = read.data ?? last;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The read of the ticks just made is not yet in: its problems are the previous ticks'.
  const waiting = read.isPlaceholderData || read.isFetching;
  const settled = !waiting && !read.error;

  const problemsAt = new Map<string, string[]>();
  const loose: string[] = [];
  if (result) {
    for (const { path, problem } of result.problems) {
      const [key, index] = path.split(".");
      const kind = DRAFT_KEY[key!];
      // The draft's items are the picked ones, in the order of the items; its tools, only those added by URL.
      const item = kind && result.items.filter((i) => i.kind === kind && i.picked && (kind !== "tool" || i.url !== undefined))[Number(index)];
      if (item) problemsAt.set(item.id, [...(problemsAt.get(item.id) ?? []), problem]);
      else loose.push(problem);
    }
  }
  const tooLarge = !!result?.limits.length;
  const blocked = !result || !settled || tooLarge || result.problems.length > 0 || business.trim() === "" || busy;

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const out = await api.plugins.exportSetup({ business: business.trim(), ...pick, download: true });
      // It reads the setup again: nothing goes out that wasn't on screen.
      if (shownOf(out) !== shownOf(result!)) {
        queryClient.setQueryData(query.queryKey, out);
        setError(t("export.changed"));
        return;
      }
      const url = URL.createObjectURL(new Blob([JSON.stringify(out.draft, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = fileNameOf(business.trim());
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      onDone();
    } catch (e) {
      setError(refusal(e, t("export.failed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogTitle>{t("export.title")}</DialogTitle>
        <DialogDescription>{t("export.description")}</DialogDescription>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!blocked) void download();
          }}
        >
          {/* Frozen while the file is read: what is saved is what was on screen when Download was pressed. */}
          <fieldset disabled={busy} className="min-w-0 space-y-5">
            <div className="space-y-1.5">
              <label htmlFor="export-business" className="text-[14px] font-medium">
                {t("export.business")}
              </label>
              <Input id="export-business" value={business} maxLength={MAX_BUSINESS} onChange={(e) => setBusiness(e.target.value)} />
              <p className="text-[13px] text-muted">{t("export.businessHint")}</p>
            </div>

            {read.error && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-[14px] text-danger">
                  {refusal(read.error, t("export.readFailed"))}
                </p>
                <Button type="button" variant="outline" disabled={read.isFetching} onClick={() => void read.refetch()}>
                  {t("export.retry")}
                </Button>
              </div>
            )}
            {!result && !read.error && <p>{t("export.reading")}</p>}

            {result && (
              <>
                <div className="space-y-1">
                  <h3 className="text-[14px] font-medium">{t("export.goes")}</h3>
                  <p className="text-[13px] text-muted">{t("export.arriveOff")}</p>
                </div>
                {KINDS.map((kind) => {
                  const items = result.items.filter((i) => i.kind === kind);
                  if (items.length === 0) return null;
                  return (
                    <Group
                      key={kind}
                      kind={kind}
                      items={items}
                      unticked={unticked}
                      settled={settled}
                      problemsAt={problemsAt}
                      toggle={(id) =>
                        setUnticked((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(id)) next.add(id);
                          return next;
                        })
                      }
                    />
                  );
                })}
                {loose.length > 0 && (
                  <p role="alert" className="text-[13px] text-danger">
                    {loose.join(" ")}
                  </p>
                )}

                <Texts result={result} />
                <LeftBehind result={result} />

                {tooLarge && (
                  <p role="alert" className="text-[14px] text-danger">
                    {t("export.tooLarge")}
                  </p>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={blocked}>
                {t("export.download")}
              </Button>
              <Button type="button" variant="ghost" onClick={onClose}>
                {t("export.cancel")}
              </Button>
            </div>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The "Export setup" button of the installed page, for those who manage the workspace, with the dialog and what it says once done. */
export function SetupExportButton() {
  const { t } = useTranslation("plugins");
  const manages = useCan("plugins");
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  if (!manages) return null;
  return (
    <>
      <Button variant="outline" onClick={() => (setDone(false), setOpen(true))}>
        {t("export.button")}
      </Button>
      {open && (
        <SetupExportDialog
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            setDone(true);
          }}
        />
      )}
      {done && (
        <p role="status" className="basis-full text-[14px] text-muted">
          {t("export.done")}
        </p>
      )}
    </>
  );
}
