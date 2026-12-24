import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { api } from "../../lib/api.ts";
import { orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useResourceEditor } from "../../lib/resource-editor.ts";
import { refusal } from "../../lib/refusal.ts";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { Empty, FormField, List } from "../settings/parts.tsx";
import { MoveEntry } from "./MoveEntry.tsx";

export type MemoryScope =
  | { scope: "workspace" }
  | { scope: "table"; tableId: string }
  | { scope: "agent"; agentId: string }
  /** The reader's own private memory with the agent. */
  | { scope: "person"; agentId: string };
type Listed = Awaited<ReturnType<typeof api.memories.list>>;
type Entry = Listed["entries"][number];

const TYPES = ["business", "practice", "fact", "reference"] as const;

/** Who wrote the entry's current revision, and when. */
function useByline() {
  const { t } = useTranslation("memory");
  const { dateTime } = useFormat();
  return (e: Pick<Entry, "author" | "updatedAt">): string => {
    const who = e.author.type === "user" ? t("byline.you") : (e.author.name ?? t("byline.deletedAgent"));
    return t("byline.line", { who, when: dateTime(e.updatedAt) });
  };
}

/** Written by a Job without `configure` and not accepted since: agents that configure don't read it. */
const unread = (e: Pick<Entry, "author" | "acceptedAt" | "removedAt">) => e.author.type === "agent" && !e.author.configure && !e.acceptedAt && !e.removedAt;

/**
 * A memory: its entries grouped by type as the index groups them, each opening in
 * a sheet with its frontmatter, body, author and time; Add, Edit and Remove; Accept and Revert
 * for an agent's entry (Accept only for one that agents that configure don't read); the removed
 * ones with Restore.
 */
export function MemoryPanel({ where, selectedId, onDismissLink }: { where: MemoryScope; selectedId?: string; onDismissLink?: () => void }) {
  const { t } = useTranslation("memory");
  const listed = useQuery(orpc.memories.list.queryOptions({ input: where }));
  const { manual, open, close } = useResourceEditor<string>(selectedId, onDismissLink);
  const showNew = manual === "new";
  const entryId = manual !== undefined ? manual : selectedId;
  const add = (
    <Button onClick={() => open("new")}>
      <Plus /> {t("add")}
    </Button>
  );
  const data = listed.data;
  const entry = data && entryId ? [...data.entries, ...data.removed].find((e) => e.id === entryId) : undefined;
  return (
    <>
      {listed.error && !data && (
        <p role="alert" className="text-[14px] text-danger">
          {t("failed")}
        </p>
      )}
      {data?.entries.length === 0 && (
        <Empty illustration={data.removed.length === 0 ? "memory" : undefined} title={t("emptyTitle")} text={t("emptyText")}>
          {add}
        </Empty>
      )}
      {data && data.entries.length > 0 && (
        <>
          <div className="mb-3 flex justify-end">{add}</div>
          {TYPES.map((type) => {
            const label = t(`type.${type}`);
            const group = data.entries.filter((e) => e.type === type);
            if (group.length === 0) return null;
            return (
              <section key={type} aria-label={label} className="mb-6">
                <h2 className="mb-2 px-1 text-[13px] font-medium text-muted">{label}</h2>
                <List>
                  {group.map((e) => (
                    <EntryRow key={e.id} entry={e} onOpen={() => open(e.id)} />
                  ))}
                </List>
              </section>
            );
          })}
        </>
      )}
      {data && data.removed.length > 0 && (
        <section aria-label={t("removed")} className="mb-6">
          <h2 className="mb-2 px-1 text-[13px] font-medium text-muted">{t("removed")}</h2>
          <List>
            {data.removed.map((e) => (
              <EntryRow key={e.id} entry={e} onOpen={() => open(e.id)} />
            ))}
          </List>
        </section>
      )}
      {(showNew || entry) && <EntrySheet key={entryId} where={where} entry={entry} onClose={close} />}
    </>
  );
}

/** The live entries a memory holds at most (`MAX_MEMORY_ENTRIES`). */
const FULL = 100;

/** What each agent learned in the reader's private conversations with it, one group for each; nobody else is given any of it. */
export function PrivateMemory({ selectedId, onDismissLink }: { selectedId?: string; onDismissLink?: () => void }) {
  const { t } = useTranslation("memory");
  const agents = useQuery(orpc.memories.mine.queryOptions());
  const [moved, setMoved] = useState<{ said: string } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  // The entry moved away with the sheet that had the focus.
  useEffect(() => {
    if (moved) status.current?.focus();
  }, [moved]);
  return (
    <section aria-labelledby="private-memory" className="mb-10">
      <h2 id="private-memory" className="px-1 text-[17px] font-semibold tracking-tight">
        {t("private.title")}
      </h2>
      <p className="mb-4 px-1 text-[14px] text-muted">{t("private.description")}</p>
      <p ref={status} tabIndex={-1} role="status" className="mb-4 px-1 text-[14px] outline-none empty:sr-only">
        {moved?.said}
      </p>
      {agents.error && !agents.data && (
        <p role="alert" className="px-1 text-[14px] text-danger">
          {t("failed")}
        </p>
      )}
      {agents.data?.length === 0 && <p className="px-1 text-[14px] text-muted">{t("private.empty")}</p>}
      {agents.data?.map((agent) => (
        <PrivateGroup key={agent.id} agent={agent} selectedId={selectedId} onDismissLink={onDismissLink} onMoved={(said) => setMoved({ said })} />
      ))}
    </section>
  );
}

function PrivateGroup({
  agent,
  selectedId,
  onDismissLink,
  onMoved,
}: {
  agent: { id: string; name: string };
  selectedId?: string;
  onDismissLink?: () => void;
  onMoved: (said: string) => void;
}) {
  const { t } = useTranslation("memory");
  const where = { scope: "person" as const, agentId: agent.id };
  const { data, error } = useQuery(orpc.memories.list.queryOptions({ input: where }));
  const { manual, open, close } = useResourceEditor<string>(selectedId, onDismissLink);
  const entryId = manual !== undefined ? manual : selectedId;
  const entry = data && entryId ? [...data.entries, ...data.removed].find((e) => e.id === entryId) : undefined;
  const heading = `private-memory-${agent.id}`;
  const rows = (entries: Entry[]) => (
    <List>
      {entries.map((e) => (
        <EntryRow key={e.id} entry={e} onOpen={() => open(e.id)} />
      ))}
    </List>
  );
  return (
    <section aria-labelledby={heading} className="mb-6">
      <h3 id={heading} className="mb-2 px-1 text-[13px] font-medium text-muted">
        {t("private.with", { agent: agent.name })}
      </h3>
      {error && !data && (
        <p role="alert" className="px-1 text-[14px] text-danger">
          {t("failed")}
        </p>
      )}
      {data && data.entries.length >= FULL && <p className="mb-2 px-1 text-[13px] text-muted">{t("private.full", { agent: agent.name })}</p>}
      {data && data.entries.length > 0 && rows(data.entries)}
      {data && data.removed.length > 0 && (
        <section aria-label={t("removed")} className="mt-3">
          <h4 className="mb-2 px-1 text-[13px] font-medium text-muted">{t("removed")}</h4>
          {rows(data.removed)}
        </section>
      )}
      {entry && (
        <EntrySheet
          key={entryId}
          where={where}
          entry={entry}
          onClose={close}
          onMoved={(said) => {
            close();
            onMoved(said);
          }}
        />
      )}
    </section>
  );
}

function EntryRow({ entry: askedEntry, onOpen }: { entry: Entry; onOpen: () => void }) {
  // Shown with its hidden characters written out (`visibleText`).
  const entry = visibleDeep(askedEntry);
  const { t } = useTranslation("memory");
  const byline = useByline();
  return (
    <li>
      <button type="button" onClick={onOpen} className="block w-full px-5 py-3 text-left transition hover:bg-hover">
        <span className="block truncate text-[15px] font-medium">{entry.name}</span>
        <span className="block truncate text-[13px] text-muted">{entry.description}</span>
        <span className="block truncate text-[12px] text-faint">
          <span className="font-mono">{entry.path}</span> · {byline(entry)}
          {unread(entry) && <> · {t("notRead")}</>}
        </span>
      </button>
    </li>
  );
}

/** An entry as read before Accept, `shown` being it with its hidden characters written out. */
function EntryView({ entry, shown }: { entry: Entry; shown: Entry }) {
  const { t } = useTranslation("memory");
  return (
    <>
      {JSON.stringify(shown) !== JSON.stringify(entry) && (
        <p role="note" className="rounded-lg bg-hover px-3 py-2 text-[13px] text-danger">
          {t("hiddenText")}
        </p>
      )}
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted">{t("path")}</dt>
        <dd className="font-mono">{shown.path}</dd>
        <dt className="text-muted">{t("description")}</dt>
        <dd>{shown.description}</dd>
        <dt className="text-muted">{t("typeLabel")}</dt>
        <dd>{TYPES.some((x) => x === entry.type) ? t(`type.${entry.type}`) : shown.type}</dd>
      </dl>
      <pre className="whitespace-pre-wrap break-words rounded-lg bg-stripe p-3 text-[13px]">{shown.body}</pre>
    </>
  );
}

/** One entry: read, then edited in place; or a new one; with `onMoved`, a private one can move to a shared memory. Mount it only while open. */
function EntrySheet({ where, entry, onClose, onMoved }: { where: MemoryScope; entry?: Entry; onClose: () => void; onMoved?: (said: string) => void }) {
  const { t } = useTranslation("memory");
  const byline = useByline();
  const write = useMutation(orpc.memories.write.mutationOptions());
  const remove = useMutation(orpc.memories.remove.mutationOptions());
  const accept = useMutation(orpc.memories.accept.mutationOptions());
  const revert = useMutation(orpc.memories.revert.mutationOptions());
  const restore = useMutation(orpc.memories.restore.mutationOptions());
  const [editing, setEditing] = useState(!entry);
  const [path, setPath] = useState(entry?.path ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<string>("fact");
  const [body, setBody] = useState("");
  // The entry's revision the edit started from.
  const [revision, setRevision] = useState<number>();
  const [error, setError] = useState<string | null>(null);
  // The revision the sheet opened on: a read of the list meanwhile doesn't make Accept take words not read.
  const [opened] = useState(entry?.revision ?? 0);
  const busy = write.isPending || remove.isPending || accept.isPending || revert.isPending || restore.isPending;

  async function run(action: () => Promise<unknown>, fallback: string, close = true) {
    setError(null);
    try {
      await action();
      if (close) onClose();
    } catch (e) {
      setError(refusal(e, fallback, ["BAD_REQUEST"]));
    }
  }

  /** Edits the entry as it is now: an agent may have rewritten it since the sheet opened. */
  function edit(now: Entry) {
    setName(now.name);
    setDescription(now.description);
    setType(now.type);
    setBody(now.body);
    setRevision(now.revision);
    setEditing(true);
  }

  const agentEntry = entry?.author.type === "agent" && !entry.removedAt;
  // What is read before Accept: its hidden characters written out (`visibleText`); edited as it is.
  const shown = entry && visibleDeep(entry);
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto bg-surface sm:max-w-lg">
        <SheetHeader className="px-6 pt-6">
          <SheetTitle className="text-[20px] tracking-tight">{shown ? shown.name : t("add")}</SheetTitle>
          <SheetDescription>{shown ? byline(shown) : t("addText")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-6 pb-6">
          {entry?.author.type === "agent" && entry.author.runId && (
            <Link to="/settings/workflows/runs/$runId" params={{ runId: entry.author.runId }} className="text-[13px] text-accent hover:underline">
              {t("byline.openJob")}
            </Link>
          )}
          {editing ? (
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => write.mutateAsync({ where, entry: { path, name, description, type, body }, revision }), t("saveFailed"));
              }}
            >
              <FormField label={t("path")} htmlFor="memory-path" hint={t("pathHint")}>
                <Input id="memory-path" value={path} onChange={(e) => setPath(e.target.value)} readOnly={!!entry} required />
              </FormField>
              <FormField label={t("name")} htmlFor="memory-name">
                <Input id="memory-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />
              </FormField>
              <FormField label={t("description")} htmlFor="memory-description" hint={t("descriptionHint")}>
                <Input id="memory-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={150} required />
              </FormField>
              <FormField label={t("typeLabel")} htmlFor="memory-type">
                <select id="memory-type" className={selectClass} value={type} onChange={(e) => setType(e.target.value)}>
                  {TYPES.map((value) => (
                    <option key={value} value={value}>
                      {t(`type.${value}`)}
                    </option>
                  ))}
                </select>
              </FormField>
              <FormField label={t("body")} htmlFor="memory-body">
                <Textarea id="memory-body" value={body} onChange={(e) => setBody(e.target.value)} maxLength={8000} rows={10} />
              </FormField>
              <div className="flex gap-2">
                <SaveButton pending={busy} disabled={busy}>
                  {t("save")}
                </SaveButton>
                <Button type="button" variant="ghost" onClick={() => (entry ? setEditing(false) : onClose())}>
                  {t("cancel")}
                </Button>
              </div>
            </form>
          ) : (
            entry &&
            shown && (
              <>
                <EntryView entry={entry} shown={shown} />
                {unread(entry) && (
                  <div className="text-[13px] text-muted">
                    <p className="font-medium text-fg">{t("notRead")}</p>
                    <p>{t("acceptText")}</p>
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {entry.removedAt ? (
                    <Button disabled={busy} onClick={() => void run(() => restore.mutateAsync({ id: entry.id }), t("restoreFailed"))}>
                      {t("restore")}
                    </Button>
                  ) : (
                    <>
                      <Button variant="outline" onClick={() => edit(entry)}>
                        {t("edit")}
                      </Button>
                      {onMoved && <MoveEntry id={entry.id} revision={entry.revision} onMoved={onMoved} />}
                      {unread(entry) && (
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => void run(() => accept.mutateAsync({ id: entry.id, revision: opened }), t("acceptFailed"))}
                        >
                          {t("accept")}
                        </Button>
                      )}
                      {agentEntry && (
                        <Button variant="outline" disabled={busy} onClick={() => void run(() => revert.mutateAsync({ id: entry.id }), t("revertFailed"))}>
                          {t("revert")}
                        </Button>
                      )}
                      <Button variant="ghost" disabled={busy} onClick={() => void run(() => remove.mutateAsync({ id: entry.id }), t("removeFailed"))}>
                        {t("remove")}
                      </Button>
                    </>
                  )}
                </div>
              </>
            )
          )}
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
