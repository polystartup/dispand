import { openToAll, ownersAlone } from "@dispand/domain/access/settings";
import { HIDDEN_TABLE } from "@dispand/domain/data/fields";
import { tableIdsOf, validateDataSteps, type TableSchema } from "@dispand/domain/workflows/data-steps";
import { deriveExpectedOutputs, validateAgents, validateWorkflow } from "@dispand/domain/workflows/derive";
import { addStep, type AddAt, stepTable, type StepType, type WorkflowDef } from "@dispand/domain/workflows/model";
import { hashKey, useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ChevronLeft, Ellipsis, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { accessApi, ItemAccess } from "../components/access/ItemAccess.tsx";
import { extraOf } from "../components/access/KindNotes.tsx";
import { AddToPage } from "../components/dashboard/AddToPage.tsx";
import { BannerSlot, focusOnMount } from "../components/settings/parts.tsx";
import { ReadOnlyCanvas } from "../components/workflow/AddStepMenu.tsx";
import { Canvas } from "../components/workflow/Canvas.tsx";
import { WorkflowTabs } from "../components/workflow/Runs.tsx";
import { StepPanel } from "../components/workflow/StepPanel.tsx";
import { Autosaver, saverFor, unsaved, type SaveState } from "../components/workflow/autosave.ts";
import { qualifiedName } from "@dispand/domain/plugins/names";
import { api, orpc } from "../lib/api.ts";
import { usePageTitle } from "../lib/page-title.ts";
import { refused } from "../lib/run-watch.ts";
import { isNotFound, refusal } from "../lib/refusal.ts";
import { noteChangeRefused } from "../lib/role-change.ts";

export const Route = createFileRoute("/_app/settings/workflows/$id")({ component: WorkflowPage });

function WorkflowPage() {
  const { id } = Route.useParams();
  return <EditWorkflow key={id} id={id} />;
}

function EditWorkflow({ id }: { id: string }) {
  // Read again on every visit, except while edits of the last one wait to be saved: the cache holds them.
  const [waiting] = useState(() => unsaved(id));
  const workflow = useQuery(orpc.workflows.get.queryOptions({ input: { id }, staleTime: Infinity, refetchOnMount: waiting || "always" }));
  if (workflow.error && !workflow.data) return <Failed />;
  if (!workflow.data || !(waiting || workflow.isFetchedAfterMount)) return null;
  return <Editor workflow={workflow.data} gone={refused(workflow.error)} />;
}

function Failed() {
  const { t } = useTranslation("workflows");
  return (
    <p role="alert" className="text-[14px] text-danger">
      {t("editor.failed")}
    </p>
  );
}

type Workflow = Awaited<ReturnType<typeof api.workflows.get>>;

/** The tables loaded so far, without one refused since, and whether every one has answered (found or not). */
function combineTables(results: UseQueryResult<TableSchema>[]) {
  return { tables: results.flatMap((r) => (r.data && !isNotFound(r.error) ? [r.data] : [])), settled: results.every((r) => !r.isPending) };
}
/** What is wrong with the workflow. An agent or a table still loading (`null`), or a table only managers open, isn't reported as gone. */
const issuesOf = (def: WorkflowDef, agents: { id: string }[] | undefined, tables: TableSchema[] | null) => [
  ...validateWorkflow(def),
  ...(agents ? validateAgents(def, new Set(agents.map((a) => a.id))) : []),
  ...(tables ? validateDataSteps({ ...def, steps: def.steps.filter((s) => stepTable(s) !== HIDDEN_TABLE) }, tables) : []),
];
type Ask = { takeOver?: true; workspaceKey?: boolean };
type SaveInput = { id: string; name: string; def: WorkflowDef } & Ask;
/** The version each workflow's edits are made from: the one opened, then what each save made. */
const editedFrom = new Map<string, number>();
/** Each workflow's steps sent since its last answered save without hearing back, with the version they would have made: the server may hold any of them. */
const unheard = new Map<string, Set<string>>();
/** Equal for equal steps at one version, whatever their key order, which the database doesn't keep. Someone may bring old steps back as a later version. */
const stepsKey = (def: WorkflowDef, version: number) => hashKey([def, version]);
const refusedAsOlder = (error: unknown) => (error as { code?: string }).code === "CONFLICT";

async function send(input: SaveInput): Promise<Workflow> {
  try {
    const saved = await api.workflows.update({ ...input, version: editedFrom.get(input.id) });
    editedFrom.set(input.id, saved.version);
    unheard.delete(input.id);
    return saved;
  } catch (error) {
    if (!refusedAsOlder(error)) unheard.set(input.id, (unheard.get(input.id) ?? new Set()).add(stepsKey(input.def, editedFrom.get(input.id)! + 1)));
    throw error;
  }
}
/** Saves; refused over a newer version that is this page's own, from a save whose answer was lost, it goes on from that one. */
async function save(input: SaveInput): Promise<Workflow> {
  try {
    return await send(input);
  } catch (error) {
    const own = unheard.get(input.id);
    if (!own || !refusedAsOlder(error)) throw error;
    const newest = await api.workflows.get({ id: input.id });
    if (!own.has(stepsKey(newest.def, newest.version))) throw error;
    editedFrom.set(input.id, newest.version);
    return send(input);
  }
}
/** What a save still waiting asks of the schedule's owner and key: an edit queued after it carries it on. */
const askOf = (pending: SaveInput | null): Ask => ({
  ...(pending?.takeOver ? { takeOver: pending.takeOver } : {}),
  ...(pending?.workspaceKey !== undefined ? { workspaceKey: pending.workspaceKey } : {}),
});

/**
 * The agents a workflow's steps may run, as the server decides (`presentAgents`): everyone's, and on a Private workflow its
 * owner's own too. Who that is comes from its access, read once with its "Who has access" line, and again once saved.
 */
function useRunnableAgents(id: string) {
  const access = useQuery({ queryKey: ["access", "workflow", id], queryFn: () => accessApi.get({ kind: "workflow", id }), retry: false });
  const owner = access.data && ownersAlone(access.data) ? (access.data.owner?.userId ?? null) : null;
  const select = useCallback(
    <A extends { access: string; ownerId: string | null }>(agents: A[]) => agents.filter((a) => openToAll(a) || (owner !== null && a.ownerId === owner)),
    [owner],
  );
  // Read once its owner is known, so a step on their private agent isn't told missing meanwhile.
  return useQuery({ ...orpc.agents.list.queryOptions(), select, enabled: !access.isPending });
}

/** A refused autosave, which isn't one of the page's mutations, is a change lost all the same. */
const lost = (error: unknown): never => {
  noteChangeRefused(error);
  throw error;
};

/** Deletes a workflow and leaves its editor. */
function useDeleteWorkflow(getKey: readonly unknown[]) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useMutation(
    orpc.workflows.delete.mutationOptions({
      onSuccess: async () => {
        await navigate({ to: "/settings/workflows" });
        // Dropped, not marked stale: Back would show the cached copy, and the editor's last write on leaving would keep it.
        queryClient.removeQueries({ queryKey: getKey });
      },
    }),
  );
}

/** Who has access to the workflow: its line, with the dialog any item has behind Change. */
function WorkflowAccess({ id }: { id: string }) {
  return (
    <div className="mb-4">
      <ItemAccess item={{ kind: "workflow", id }} extraOf={extraOf} />
    </div>
  );
}

/** The name, the save state and the menu; one who can only view it reads the name, sees why, and has no menu. */
function Header({
  name,
  onName,
  locked,
  failed,
  status,
  onDelete,
}: {
  name: string;
  onName: (name: string) => void;
  locked: boolean;
  failed: boolean;
  status: string;
  onDelete: () => void;
}) {
  const { t } = useTranslation("workflows");
  return (
    <>
      <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <input
          aria-label={t("editor.name")}
          value={name}
          readOnly={locked}
          maxLength={100}
          onChange={(e) => onName(e.target.value)}
          className="min-h-11 min-w-0 flex-1 rounded-lg bg-transparent text-[28px] font-semibold leading-tight tracking-tight placeholder:text-faint"
          placeholder={t("editor.namePlaceholder")}
        />
        <span role="status" className={failed && !locked ? "text-[13px] text-danger" : "text-[13px] text-muted"}>
          {locked ? t("editor.status.viewOnly") : status}
        </span>
        {!locked && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={t("editor.menu")}>
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 /> {t("editor.delete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </header>
      {locked && <p className="mb-4 text-[13px] text-muted">{t("editor.viewOnly")}</p>}
    </>
  );
}

/** `gone`: the last read was refused, so the editor leaves the page, unless it holds edits that aren't saved: they would be lost with it. */
function Editor({ workflow, gone }: { workflow: Workflow; gone: boolean }) {
  const { t } = useTranslation("workflows");
  const [name, setName] = useState(workflow.name);
  const [def, setDef] = useState<WorkflowDef>(workflow.def);
  const [selected, setSelected] = useState<string | null>(workflow.def.trigger.field.id);
  const [saving, setSaving] = useState<SaveState>("saved");
  // Can view alone: read and run, never changed, so nothing is saved.
  const locked = workflow.edits === false;
  // The steps are saved under the last name while there is none, but the empty name isn't.
  const state = saving === "saved" && !name.trim() ? "unsaved" : saving;
  usePageTitle(gone && state === "saved" ? undefined : name);
  const agents = useRunnableAgents(workflow.id);
  const queryClient = useQueryClient();
  const [edited, setEdited] = useState(false);
  // Once an edit is saved, "Workflow saved" stays through the next autosaves instead of blinking.
  const [savedOnce, setSavedOnce] = useState(false);
  if (edited && state === "saved" && !savedOnce) setSavedOnce(true);
  const [getKey] = useState(() => orpc.workflows.get.queryKey({ input: { id: workflow.id } }));
  // The schedule's state and fires come with the saved workflow; pausing refreshes them.
  const pause = useMutation(orpc.workflows.setScheduleEnabled.mutationOptions());
  // Its schedule taken over, or what it runs on changed: after the edits waiting to save, with the current steps.
  // Through the autosave queue, so no save of older steps lands after it; an edit made meanwhile carries it on.
  const own = useMutation({
    mutationFn: async (ask: Ask) => {
      saver.change({ ...askOf(saver.latest), id: workflow.id, ...current.current, ...ask });
      await saver.flush();
      if (saver.state === "error" || saver.state === "conflict") throw new Error("not saved");
    },
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = useDeleteWorkflow(getKey);

  // Autosave: 800 ms after the last change, one save at a time, through one queue per workflow
  // shared by every mount of its editor; what is pending is saved when leaving.
  const [cache] = useState(() => (saved: Workflow) => {
    queryClient.setQueryData(getKey, saved);
    void queryClient.invalidateQueries({ queryKey: orpc.workflows.list.key() });
  });
  const [saver] = useState(() => {
    if (!unsaved(workflow.id)) editedFrom.set(workflow.id, workflow.version);
    return saverFor(workflow.id, () => new Autosaver<SaveInput, Workflow>((input) => save(input).catch(lost), { state: () => {}, saved: cache }));
  });
  // This editor hears the queue's state while mounted (a save left running by a previous mount included).
  useEffect(() => saver.listen({ state: setSaving, saved: cache }), [saver, cache]);
  // What a save sends.
  const current = useRef({ name, def });
  useEffect(() => {
    current.current = { name: name.trim() || workflow.name, def };
  });
  const first = useRef(true);
  useEffect(() => {
    if (first.current || locked) {
      first.current = false;
      return;
    }
    setEdited(true);
    saver.change({ ...askOf(saver.latest), id: workflow.id, ...current.current });
  }, [name, def, workflow.id, saver, locked]);
  useEffect(
    () => () => {
      // Coming back before the saves land must show these edits, not the cached older version.
      const now = current.current;
      // The data alone: a refused read stays refused.
      const read = queryClient.getQueryCache().find<Workflow>({ queryKey: getKey });
      const old = read?.state.data;
      if (old) read.setState({ ...read.state, data: { ...old, ...now } });
      // Saves still queued go on without this editor; their results keep the cache current.
      saver.listen({ state: () => {}, saved: cache });
      void saver.flush();
    },
    [saver, queryClient, getKey, cache],
  );

  // The tables its data steps use, with their fields: what wiring, descriptions and checks need.
  const tableList = useQuery(orpc.tables.list.queryOptions());
  const tableIds = useMemo(() => tableIdsOf(def).filter((id) => id !== HIDDEN_TABLE), [def]);
  const { tables, settled } = useQueries({
    queries: tableIds.map((tableId) => ({ ...orpc.tables.get.queryOptions({ input: { id: tableId } }), retry: 1 })),
    combine: combineTables,
  });
  const tableNames = useMemo(() => new Map(tableList.data?.map((t) => [t.id, t.name])), [tableList.data]);
  const expected = useMemo(() => deriveExpectedOutputs(def, tables), [def, tables]);
  const issues = useMemo(() => issuesOf(def, agents.data, settled ? tables : null), [def, agents.data, tables, settled]);
  const issueCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of issues) counts.set(i.nodeId, (counts.get(i.nodeId) ?? 0) + 1);
    return counts;
  }, [issues]);
  const agentNames = useMemo(() => new Map(agents.data?.map((a) => [a.id, qualifiedName(a.plugin?.name ?? null, a.name)])), [agents.data]);
  const panel = useRef<HTMLElement>(null);
  /** Opens a step's settings. On a phone they are under the canvas, often off the screen: they come into view, for the step already selected too. */
  const select = useCallback((nodeId: string) => {
    flushSync(() => setSelected(nodeId));
    if (window.matchMedia("(max-width: 767px)").matches) panel.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const onAdd = useCallback(
    (at: AddAt, type: StepType) => {
      const nodeId = `node_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      setDef((d) => addStep(d, at, nodeId, type));
      select(nodeId);
    },
    [select],
  );

  const status = t(`editor.status.${state}`);
  const failed = state === "error" || state === "conflict";
  // One who may not save it is told why, and taken there; a save that only failed is tried again at the next edit, and leaves them typing.
  const forbidden = state === "error" ? refusal(saver.error, "", ["FORBIDDEN"]) : "";

  if (gone && state === "saved") return <Failed />;
  return (
    <>
      <Link to="/settings/workflows" className="mb-1 inline-flex min-h-11 items-center gap-1 text-[13px] text-muted transition hover:text-fg">
        <ChevronLeft size={15} aria-hidden /> {t("editor.back")}
      </Link>
      {/* Not role="status" banners: the save state below is the page's one status. */}
      <BannerSlot>
        {savedOnce && !failed && issues.length === 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-5 py-4 shadow-card">
            <p className="text-[15px] font-medium">{t("editor.saved")}</p>
            {/* The widget copies the saved workflow: wait for the edits to land. */}
            {def.trigger.type === "manual" && (
              <AddToPage form={{ type: "workflow-form", workflowId: workflow.id }} name={name.trim()} disabled={state !== "saved"} />
            )}
          </div>
        )}
      </BannerSlot>
      <Header
        name={name}
        onName={setName}
        locked={locked}
        failed={failed}
        status={issues.length > 0 && !failed ? t("editor.issues", { status, count: issues.length }) : status}
        onDelete={() => setConfirmDelete(true)}
      />
      <WorkflowAccess id={workflow.id} />
      {forbidden && (
        <p ref={focusOnMount} tabIndex={-1} role="alert" className="mb-4 text-[14px] text-danger">
          {forbidden}
        </p>
      )}
      <WorkflowTabs id={workflow.id} />
      {agents.error && !agents.data && (
        <p role="alert" className="mb-4 text-[14px] text-danger">
          {t("editor.agentsFailed")}
        </p>
      )}
      {pause.error && (
        <p role="alert" className="mb-4 text-[14px] text-danger">
          {refusal(pause.error, t("editor.pauseFailed"))}
        </p>
      )}
      <ReadOnlyCanvas.Provider value={locked}>
        <div className="overflow-hidden rounded-2xl bg-surface/60 shadow-card md:flex md:h-[640px]">
          <div className="h-[420px] md:h-full md:min-w-0 md:flex-1">
            <Canvas
              def={def}
              agentNames={agentNames}
              tableNames={tableNames}
              selectedId={selected}
              issueCounts={issueCounts}
              onSelect={select}
              onAdd={onAdd}
              onChange={setDef}
            />
          </div>
          {selected && (
            <aside
              ref={panel}
              aria-label={t("editor.stepSettings")}
              className="bg-surface p-5 max-md:scroll-mt-[calc(3rem+var(--top-gap))] md:w-[340px] md:shrink-0 md:overflow-y-auto"
            >
              <StepPanel
                key={selected}
                def={def}
                nodeId={selected}
                agents={agents.data ?? []}
                expected={expected}
                issues={issues}
                schedule={workflow.schedule}
                fires={workflow.fires}
                onPause={(enabled) => pause.mutate({ id: workflow.id, enabled })}
                ownership={{ apply: (ask) => own.mutate(ask), busy: own.isPending, failed: own.isError }}
                tables={tables}
                tableList={tableList.data ?? []}
                onChange={setDef}
                onClose={() => setSelected(null)}
              />
            </aside>
          )}
        </div>
      </ReadOnlyCanvas.Provider>

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogTitle>{t("editor.confirm", { name: workflow.name })}</DialogTitle>
          <DialogDescription>{t("editor.confirmText")}</DialogDescription>
          {remove.error && (
            <p role="alert" className="text-[13px] text-danger">
              {remove.error.message}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              {t("editor.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={async () => {
                // Edits still queued land first: none is saved after the workflow is gone.
                await saver.flush();
                remove.mutate({ id: workflow.id });
              }}
            >
              {t("editor.delete")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
