import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, orpc } from "../../lib/api.ts";
import { refusal } from "../../lib/refusal.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

type SetupExport = Awaited<ReturnType<typeof api.plugins.exportSetup>>;
type Kind = SetupExport["items"][number]["kind"];
const KINDS: Kind[] = ["table", "tool", "agent", "trigger", "workflow"];
/** The kind of each key of a draft whose items the dialog ticks. */
const DRAFT_KEY: Record<string, Kind> = { tables: "table", tools: "tool", agents: "agent", triggers: "trigger", workflows: "workflow" };

/** What stays behind and has a line on what to do in the other workspace. */
const HINTED = ["renamedTools", "permissions", "urlTools", "skills", "remake", "rowRefs", "nameField", "consults"] as const;

type TextKey = "address" | "description" | "systemPrompt" | "instructions";

/** The texts that go out, by path in the draft: what a person should read before handing the file on. */
function textsOf({ draft }: SetupExport, label: (key: TextKey, name: string) => string) {
  const out: { path: string; label: string; text: string }[] = [];
  draft.tools.forEach((x, i) => out.push({ path: `tools.${i}.url`, label: label("address", x.name), text: x.url }));
  draft.agents.forEach((a, i) => {
    out.push({ path: `agents.${i}.description`, label: label("description", a.name), text: a.description });
    out.push({ path: `agents.${i}.systemPrompt`, label: label("systemPrompt", a.name), text: a.systemPrompt });
  });
  draft.triggers.forEach((x, i) => out.push({ path: `triggers.${i}.instructions`, label: label("instructions", x.name), text: x.instructions }));
  draft.workflows.forEach((w, i) => {
    const { trigger, steps } = w.def;
    if (trigger.field.type === "chat")
      out.push({ path: `workflows.${i}.def.trigger.field.prompt`, label: `${w.name}: ${trigger.field.label}`, text: trigger.field.prompt });
    steps.forEach((s, j) => {
      if (s.type === "agent") out.push({ path: `workflows.${i}.def.steps.${j}.prompt`, label: `${w.name}: ${s.name}`, text: s.prompt });
    });
  });
  return out.filter((o) => o.text !== "");
}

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
  return <ExportForm initial={generated || workspace?.name || ""} onClose={onClose} onDone={onDone} />;
}

/** One kind's items, each a checkbox, with what the reader refused under the ticked ones. */
function Group({
  kind,
  items,
  unticked,
  problemsAt,
  toggle,
}: {
  kind: Kind;
  items: SetupExport["items"];
  unticked: ReadonlySet<string>;
  problemsAt: Map<string, string[]>;
  toggle: (id: string) => void;
}) {
  const { t } = useTranslation("plugins");
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1 text-[14px] font-medium">{t(`export.kinds.${kind}`)}</legend>
      {items.map((item) => {
        const on = !unticked.has(item.id);
        const problems = on ? (problemsAt.get(item.id) ?? []) : [];
        return (
          <div key={item.id}>
            <label className="flex min-h-11 items-center gap-2 text-[14px]">
              <input type="checkbox" checked={on} aria-describedby={problems.length ? `problem-${item.id}` : undefined} onChange={() => toggle(item.id)} />
              {item.name}
            </label>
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

/** What goes out in full, and what stays behind. */
function Outgoing({ result, flagged }: { result: SetupExport; flagged: ReadonlySet<string> }) {
  const { t } = useTranslation("plugins");
  const labelOf = (key: TextKey, name: string) => t(`export.text.${key}`, { name });
  return (
    <>
      <section aria-labelledby="export-texts" className="space-y-2">
        <h3 id="export-texts" className="text-[14px] font-medium">
          {t("export.texts")}
        </h3>
        {textsOf(result, labelOf).map((x) => (
          <div key={x.path} className={flagged.has(x.path) ? "rounded-xl bg-warning/15 p-2" : "p-2"} data-flagged={flagged.has(x.path) || undefined}>
            <label htmlFor={`text-${x.path}`} className="text-[13px] font-medium">
              {x.label}
            </label>
            <textarea
              id={`text-${x.path}`}
              readOnly
              value={x.text}
              rows={Math.min(8, x.text.split("\n").length + 1)}
              className="mt-1 w-full rounded-xl border border-input bg-surface p-2 font-mono text-[13px]"
            />
            {flagged.has(x.path) && <p className="text-[13px] font-medium text-danger">{t("export.flag")}</p>}
          </div>
        ))}
      </section>

      {result.leftBehind.length > 0 && (
        <section aria-labelledby="export-left" className="space-y-1">
          <h3 id="export-left" className="text-[14px] font-medium">
            {t("export.leftBehind")}
          </h3>
          <ul className="text-[13px] text-muted">
            {result.leftBehind.map((l) => {
              const hint = HINTED.find((kind) => kind === l.kind);
              return (
                <li key={l.kind}>
                  {t("export.left", { kind: t(`export.leftKinds.${l.kind}`), names: l.names.join(", ") })}
                  {hint && <p>{t(`export.leftHints.${hint}`)}</p>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

function ExportForm({ initial, onClose, onDone }: { initial: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation("plugins");
  const [business, setBusiness] = useState(initial);
  // What is read is named by the first name: the file's own name is the field's, at download.
  const [seed] = useState(initial);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [first, setFirst] = useState<SetupExport | null>(null);
  const ids = first?.items.map((i) => i.id).filter((id) => !unticked.has(id));
  const read = useQuery({
    ...orpc.plugins.exportSetup.queryOptions({ input: { business: seed, ...(unticked.size ? { pick: ids ?? [] } : {}) } }),
    placeholderData: keepPreviousData,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (read.data && !first) setFirst(read.data);
  const result = read.data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The read of the ticks just made is not yet in: its problems are the previous ticks'.
  const waiting = read.isPlaceholderData || read.isFetching;

  const problemsAt = new Map<string, string[]>();
  const loose: string[] = [];
  if (result) {
    for (const { path, problem } of result.problems) {
      const [key, index] = path.split(".");
      const kind = DRAFT_KEY[key!];
      // The draft's items are the picked ones, in the order of the items.
      const item = kind ? result.items.filter((i) => i.kind === kind && i.picked)[Number(index)] : undefined;
      if (item) problemsAt.set(item.id, [...(problemsAt.get(item.id) ?? []), problem]);
      else loose.push(problem);
    }
  }
  const flagged = new Set(result?.flags.map((f) => f.path));
  const tooLarge = !!result?.limits.length;
  const blocked = !result || waiting || tooLarge || result.problems.length > 0 || business.trim() === "" || busy;

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const out = await api.plugins.exportSetup({ business: business.trim(), ...(unticked.size ? { pick: ids ?? [] } : {}), download: true });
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
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogTitle>{t("export.title")}</DialogTitle>
        <DialogDescription>{t("export.description")}</DialogDescription>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!blocked) void download();
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor="export-business" className="text-[14px] font-medium">
              {t("export.business")}
            </label>
            <Input id="export-business" value={business} maxLength={200} onChange={(e) => setBusiness(e.target.value)} />
            <p className="text-[13px] text-muted">{t("export.businessHint")}</p>
          </div>

          {read.error && !result && (
            <p role="alert" className="text-[14px] text-danger">
              {refusal(read.error, t("export.readFailed"))}
            </p>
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

              <Outgoing result={result} flagged={flagged} />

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
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The "Export setup" button of the installed page, for those who manage the workspace, with the dialog and what it says once done. */
export function SetupExportButton() {
  const { t } = useTranslation("plugins");
  const role = useWorkspaces().current?.role;
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  if (role !== "owner" && role !== "manager") return null;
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
