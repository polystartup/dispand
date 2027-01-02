import "@xyflow/react/dist/style.css";
import {
  Background,
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getViewportForBounds,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
  useUpdateNodeInternals,
} from "@xyflow/react";
import { Bot, CircleAlert, Clock, Database, GitBranch, Hourglass, MessageCircle, MousePointerClick, Repeat, X } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  connect,
  disconnect,
  loopOf,
  nodesOf,
  type AddAt,
  type ConditionStep,
  type DataStep,
  type Edge as WorkflowEdge,
  type LoopStep,
  type StepType,
  timeElse,
  type WaitStep,
  type WorkflowDef,
} from "@dispand/domain/workflows/model";
import { useText } from "@/lib/message";
import { cn } from "@/lib/utils";
import { AddStepMenu, ReadOnlyCanvas } from "./AddStepMenu.tsx";
import { decelerate, INSERT, useInsertMotion } from "./insert-motion.ts";
import { CARD, GROUP, layoutWorkflow } from "./layout.ts";
import { describeCondition } from "./panels/ConditionPanel.tsx";
import { describeDataStep } from "./panels/DataPanel.tsx";
import { useDescribeSchedule } from "./panels/ScheduleTriggerPanel.tsx";

type CardData = {
  title: string;
  subtitle: string;
  kind: "button" | "chat" | "schedule" | "agent" | "condition" | "data" | "wait";
  selected: boolean;
  issues: number;
  /** In a loop's body: its "+" doesn't offer "For each". */
  inLoop: boolean;
  /** A wait for a row or a change: its Else is taken when the deadline passes. */
  deadline: boolean;
  /** The branches it shows: a wait for a time has no Else, unless a saved link still leaves from it (flagged as an issue). */
  branches: readonly Branch[];
  /** A wait for a time's leftover Else: nothing more is added on it, its link can still be removed. */
  leftover: boolean;
  /** Adds a step after this node: on `branch` for a condition or a wait. */
  onAdd: (type: StepType, branch?: Branch) => void;
};
/** A loop: its box around the body, the title above it and the "+" that adds the body's first step. */
type GroupData = {
  name: string;
  title: string;
  subtitle: string;
  empty: boolean;
  selected: boolean;
  issues: number;
  onAdd: (type: StepType) => void;
  onAddInside: (type: StepType) => void;
};
type Branch = NonNullable<WorkflowEdge["branch"]>;
type LinkData = {
  fromName: string;
  toName: string;
  branch?: Branch;
  /** A wait's Else: named for its deadline (`branchLabel`). */
  deadline?: boolean;
  /** A time wait's leftover Else: nothing is inserted on it, it can still be removed. */
  leftover?: boolean;
  inLoop: boolean;
  onAdd: (type: StepType) => void;
  onRemove: () => void;
};

const icons = { button: MousePointerClick, chat: MessageCircle, schedule: Clock, agent: Bot, condition: GitBranch, data: Database, wait: Hourglass };
/** Where a condition's Then and Else leave its card. */
const BRANCHES = ["then", "else"] as const;
const branchAt: Record<Branch, string> = { then: "25%", else: "75%" }; // NOSONAR: `then` is a word, not a function
const handle = "!size-2.5 !border-0 !bg-faint";

function Card({ id, data }: NodeProps<Node<CardData>>) {
  const { t } = useTranslation("workflows");
  // A wait's Else handle comes and goes with what it waits for: React Flow measures handles only when told.
  const updateInternals = useUpdateNodeInternals();
  const shown = data.branches.join();
  useEffect(() => updateInternals(id), [updateInternals, id, shown]);
  const Icon = icons[data.kind];
  const title = data.title || t("untitled");
  const issues = t("canvas.issues", { count: data.issues });
  return (
    <div className={cn("relative flex h-16 w-64 items-center gap-3 rounded-2xl bg-surface px-4 shadow-card transition", data.selected && "ring-2 ring-accent")}>
      {/* Nothing runs before the trigger: it takes no link. */}
      {(data.kind === "agent" || data.kind === "condition" || data.kind === "data" || data.kind === "wait") && (
        <Handle type="target" position={Position.Top} className={handle} />
      )}
      <span
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-xl",
          data.kind === "button" || data.kind === "chat" || data.kind === "schedule" ? "bg-active text-fg" : "bg-accent/10 text-accent",
        )}
      >
        <Icon size={18} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium">{title}</span>
        <span className="block truncate text-[12px] text-muted">{data.subtitle}</span>
      </span>
      {data.issues > 0 && (
        <span className="text-danger" title={issues}>
          <CircleAlert size={16} aria-label={issues} />
        </span>
      )}
      {data.kind === "condition" || data.kind === "wait" ? (
        // Its links out leave from the handle of their branch, each with its own "+".
        data.branches.map((branch) => (
          <span key={branch}>
            <Handle id={branch} type="source" position={Position.Bottom} className={handle} style={{ left: branchAt[branch] }} />
            {/* The "+" sits under its handle, its label after it, however long. */}
            <span className="absolute top-full mt-1 flex -translate-x-1/2 pointer-coarse:mt-[19px]" style={{ left: branchAt[branch] }}>
              {!(branch === "else" && data.leftover) && (
                <AddStepMenu
                  onPick={(type) => data.onAdd(type, branch)}
                  label={t("canvas.addOnBranch", { name: title, branch: t(`canvas.${branch}`) })}
                  inLoop={data.inLoop}
                />
              )}
              <span className="absolute top-1/2 left-full ml-1 -translate-y-1/2 text-[11px] font-medium whitespace-nowrap text-muted">
                {branchLabel(t, branch, data.deadline)}
              </span>
            </span>
          </span>
        ))
      ) : (
        <>
          <Handle type="source" position={Position.Bottom} className={handle} />
          <AddStepMenu
            onPick={(type) => data.onAdd(type)}
            label={t("canvas.addAfter", { name: title })}
            className="absolute top-full left-1/2 mt-1 -translate-x-1/2 pointer-coarse:mt-[19px]"
            inLoop={data.inLoop}
          />
        </>
      )}
    </div>
  );
}

/** A wait step's card line, naming its table; none for another node. */
/** A branch's label: a wait's Else says it is the deadline's. */
const branchLabel = (t: TFunction<"workflows">, branch: Branch, deadline: boolean) =>
  branch === "else" && deadline ? t("canvas.elseDeadline") : t(`canvas.${branch}`);

/** A card's `deadline` and `branches`: a wait for a time shows Else only for a link already there. */
const waitBranches = (def: WorkflowDef, id: string) => {
  const timeOnly = def.steps.some((s) => s.id === id && s.type === "wait" && s.waitFor === "time");
  const linked = def.edges.some((e) => e.from === id && e.branch === "else");
  return { deadline: hasDeadline(def, id), branches: timeOnly && !linked ? (["then"] as const) : BRANCHES, leftover: timeOnly && linked };
};

/** Whether `id` is a wait with a deadline: for a row or a change, not a time. */
const hasDeadline = (def: WorkflowDef, id: string) => def.steps.some((s) => s.id === id && s.type === "wait" && s.waitFor !== "time");

function describeWait(t: TFunction<"workflows">, def: WorkflowDef, id: string, tableNames: Map<string, string>): string | null {
  const step = def.steps.find((s): s is WaitStep => s.id === id && s.type === "wait");
  if (!step) return null;
  if (step.waitFor === "time") return t("canvas.waitTime");
  return t(step.waitFor === "row" ? "canvas.waitRow" : "canvas.waitEvent", { table: tableNames.get(step.tableId) ?? "…" });
}

function Group({ data }: NodeProps<Node<GroupData>>) {
  const { t } = useTranslation("workflows");
  const issues = t("canvas.issues", { count: data.issues });
  return (
    <div className={cn("relative size-full rounded-3xl bg-hover/50 transition", data.selected && "ring-2 ring-accent")}>
      <Handle type="target" position={Position.Top} className={handle} />
      <div className="flex items-center gap-2 px-4 pt-3 text-[13px]">
        <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent">
          <Repeat size={14} aria-hidden />
        </span>
        <span className="min-w-0 truncate font-medium">{data.title}</span>
        <span className="shrink-0 text-muted">{data.subtitle}</span>
        {data.issues > 0 && <CircleAlert size={16} className="ml-auto shrink-0 text-danger" aria-label={issues} />}
      </div>
      {data.empty && (
        <div className="absolute inset-x-0 flex flex-col items-center gap-1" style={{ top: GROUP.header + 8 }}>
          <AddStepMenu onPick={data.onAddInside} label={t("canvas.addInside", { name: data.name })} inLoop />
          <span className="text-[11px] text-muted">{t("canvas.repeatHere")}</span>
        </div>
      )}
      <Handle type="source" position={Position.Bottom} className={handle} />
      <AddStepMenu
        onPick={data.onAdd}
        label={t("canvas.addAfter", { name: data.name })}
        className="absolute top-full left-1/2 mt-1 -translate-x-1/2 pointer-coarse:mt-[19px]"
      />
    </div>
  );
}

/** A link, with a "+" at its middle to add a step on it and, once selected, a "×" to remove it. */
function Link({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, data, markerEnd, style }: EdgeProps<Edge<LinkData>>) {
  const { t } = useTranslation("workflows");
  const readOnly = useContext(ReadOnlyCanvas);
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={{ ...style, ...(selected ? { stroke: "var(--accent)", strokeWidth: 2 } : {}) }} />
      {data && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan absolute flex items-center gap-1"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, opacity: style?.opacity }}
          >
            {data.branch && (
              <span className="rounded-full bg-surface px-1.5 text-[11px] font-medium text-muted shadow-card">
                {branchLabel(t, data.branch, !!data.deadline)}
              </span>
            )}
            {!data.leftover && (
              <AddStepMenu onPick={data.onAdd} label={t("canvas.addBetween", { from: data.fromName, to: data.toName })} inLoop={data.inLoop} />
            )}
            {selected && !readOnly && (
              <button
                type="button"
                onClick={data.onRemove}
                aria-label={t("canvas.removeLink", { from: data.fromName, to: data.toName })}
                className="touch-area pointer-events-auto absolute left-full ml-1 pointer-coarse:ml-8 grid size-6 place-items-center rounded-full bg-surface text-danger shadow-card transition [--down:26px] [--left:26px] [--right:26px] [--up:26px] hover:bg-hover"
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

// Not "group": React Flow styles that name itself.
const nodeTypes = { card: Card, loop: Group };
const edgeTypes = { link: Link };
const DELETE_KEYS = ["Backspace", "Delete"];
// 0.3 in React Flow 12's legacy units is 11.5%: v13 reads a number as pixels.
const FIT = { maxZoom: 1, padding: "11.5%" } as const;
const MIN_ZOOM = 0.4;
/** On a touch screen a wide graph is panned, not shrunk: text stays readable and the "+" at least 44px apart (layout.ts). */
const TOUCH_MIN_ZOOM = 0.85;
const TOUCH_TOP = 24;
const edgeId = (e: { from: string; to: string }) => `${e.from}->${e.to}`;

const COARSE = "(pointer: coarse)";
/** Whether the screen is touched: the server's page (and a first render) is the one for a pointer. */
function useCoarse() {
  return useSyncExternalStore(
    (notify) => {
      const query = matchMedia(COARSE);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => matchMedia(COARSE).matches,
    () => false,
  );
}

/**
 * On a touch screen the hit area of each small button (styles.css, `touch-area`) is 44px, but stops
 * at the middle of the way to the nearest button (closer than 44px, they share the gap) or at the
 * edge of a link handle. Set in screen pixels, from where the buttons are now, in the canvas's own units.
 */
function useTouchReach(box: RefObject<HTMLDivElement | null>, scene: unknown) {
  const place = useCallback(() => {
    if (!box.current || !matchMedia(COARSE).matches) return;
    const spots = [...box.current.querySelectorAll<HTMLElement>(".touch-area, .react-flow__handle")].map((el) => {
      const r = el.getBoundingClientRect();
      return { el, x: r.x + r.width / 2, y: r.y + r.height / 2, size: r.width, zoom: r.width / el.offsetWidth, handle: el.matches(".react-flow__handle") };
    });
    for (const p of spots.filter((spot) => !spot.handle)) {
      // Where a handle is, drawing a link starts there: the area stops at its edge, not halfway.
      const reach = (dx: number, dy: number) => {
        const near = spots.filter((q) => q !== p && (dx ? Math.abs(q.y - p.y) < 22 && (q.x - p.x) * dx > 0 : Math.abs(q.x - p.x) < 22 && (q.y - p.y) * dy > 0));
        const gaps = near.map((q) => (q.handle ? Math.hypot(q.x - p.x, q.y - p.y) - q.size / 2 : Math.hypot(q.x - p.x, q.y - p.y) / 2));
        return `${Math.max(0, Math.min(22, ...gaps)) / p.zoom}px`;
      };
      p.el.style.setProperty("--left", reach(-1, 0));
      p.el.style.setProperty("--right", reach(1, 0));
      p.el.style.setProperty("--up", reach(0, -1));
      p.el.style.setProperty("--down", reach(0, 1));
    }
  }, [box]);
  useLayoutEffect(() => place(), [place, scene]);
  return place;
}

/**
 * Fits the view when the graph's shape changes, not on every edit of a step. While an insert plays,
 * the view eases to where the graph ends up, with the cards, instead of fitting where they start.
 */
function useFitOnShape(
  box: RefObject<HTMLDivElement | null>,
  { nodes, edges, moving, touch }: { nodes: Node[]; edges: Edge[]; moving: boolean; touch: boolean },
) {
  const flow = useRef<ReactFlowInstance<Node<CardData | GroupData>, Edge<LinkData>> | null>(null);
  const [ready, setReady] = useState(false);
  // Once the view is that of a graph bigger than the screen, the person moves it: an edit leaves it where it is.
  const panned = useRef(false);
  const fit = useEffectEvent(() => {
    const el = box.current;
    if (!flow.current || !el) return;
    if (!moving && !touch) {
      void flow.current.fitView(FIT);
      return;
    }
    const top = nodes.filter((n) => !n.parentId);
    const x = Math.min(...top.map((n) => n.position.x));
    const y = Math.min(...top.map((n) => n.position.y));
    const bounds = {
      x,
      y,
      width: Math.max(...top.map((n) => n.position.x + (n.width ?? 0))) - x,
      height: Math.max(...top.map((n) => n.position.y + (n.height ?? 0))) - y,
    };
    const viewport = getViewportForBounds(bounds, el.clientWidth, el.clientHeight, touch ? TOUCH_MIN_ZOOM : MIN_ZOOM, FIT.maxZoom, FIT.padding);
    // A graph too big for the screen at that scale starts at its trigger, and is panned from there.
    if (touch && viewport.zoom <= TOUCH_MIN_ZOOM) {
      // Where it was panned is kept, unless an edit left the graph out of view.
      const now = flow.current.getViewport();
      const seen = { x: -now.x / now.zoom, y: -now.y / now.zoom, w: el.clientWidth / now.zoom, h: el.clientHeight / now.zoom };
      const inView = bounds.x < seen.x + seen.w && bounds.x + bounds.width > seen.x && bounds.y < seen.y + seen.h && bounds.y + bounds.height > seen.y;
      if (panned.current && inView) return;
      panned.current = true;
      viewport.y = TOUCH_TOP - y * viewport.zoom;
    }
    void flow.current.setViewport(viewport, moving ? { duration: INSERT.move, ease: decelerate } : undefined);
  });
  const shape = `${nodes.map((n) => n.id).join()}|${edges.map((e) => e.id).join()}`;
  useEffect(() => fit(), [shape, touch, ready]);
  return (instance: ReactFlowInstance<Node<CardData | GroupData>, Edge<LinkData>>) => {
    flow.current = instance;
    setReady(true);
  };
}

/**
 * What a click on a step or a link selects, and `keyboard`: Enter and Space on a focused one do the
 * same, which React Flow leaves out, and screen readers are told so.
 */
function useSelection(onSelect: (nodeId: string) => void, readOnly: boolean) {
  const { t } = useTranslation("workflows");
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const selectNode = (id: string) => {
    setSelectedEdge(null);
    onSelect(id);
  };
  // React Flow's own say, in English, that a step can be moved and removed.
  const ariaLabelConfig = useMemo(() => ({ "node.a11yDescription.default": t("canvas.stepHelp"), "edge.a11yDescription.default": t("canvas.linkHelp") }), [t]);
  const onKeyDown = (e: KeyboardEvent) => {
    // A button inside a card keeps its own keys.
    const focused = e.target as Element;
    const id = focused.getAttribute("data-id");
    if (!id || (e.key !== "Enter" && e.key !== " ")) return;
    if (focused.matches(".react-flow__node")) selectNode(id);
    else if (focused.matches(".react-flow__edge")) setSelectedEdge(id);
    else return;
    e.preventDefault();
  };
  // Only to read: no link is made, and no key removes one (its "×" is gone too): React Flow then calls neither.
  const edits = readOnly ? { deleteKeyCode: null, nodesConnectable: false } : { deleteKeyCode: DELETE_KEYS };
  return { selectedEdge, setSelectedEdge, selectNode, keyboard: { ariaLabelConfig, onKeyDown, ...edits } };
}

/**
 * The workflow as a graph, laid out top to bottom: "+" under every card and on every link adds a
 * step there; dragging from a card's bottom handle to another's top links them.
 */
export function Canvas({
  def,
  agentNames,
  tableNames,
  selectedId,
  issueCounts,
  onSelect,
  onAdd,
  onChange,
}: {
  def: WorkflowDef;
  agentNames: Map<string, string>;
  tableNames: Map<string, string>;
  selectedId: string | null;
  issueCounts: Map<string, number>;
  onSelect: (nodeId: string) => void;
  onAdd: (at: AddAt, type: StepType) => void;
  onChange: (def: WorkflowDef) => void;
}) {
  const { t } = useTranslation("workflows");
  const describeSchedule = useDescribeSchedule();
  const touch = useCoarse();
  const { selectedEdge, setSelectedEdge, selectNode, keyboard } = useSelection(onSelect, useContext(ReadOnlyCanvas));
  const text = useText();
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    if (!refusal) return;
    const timer = setTimeout(() => setRefusal(null), 4000);
    return () => clearTimeout(timer);
  }, [refusal]);

  const { nodes, edges } = useMemo(() => {
    const list = nodesOf(def);
    const names = new Map(list.map((n) => [n.id, n.name || t("untitled")]));
    const trigger = def.trigger.field;
    const layout = layoutWorkflow(def, touch);
    const condition = (id: string) => def.steps.find((s): s is ConditionStep => s.id === id && s.type === "condition");
    const dataStep = (id: string) => def.steps.find((s): s is DataStep => s.id === id && s.type === "data");
    const loop = (id: string) => def.steps.find((s): s is LoopStep => s.id === id && s.type === "loop");
    const listName = (step: LoopStep) => {
      const source = step.list && list.find((n) => n.id === step.list!.nodeId);
      return source && step.list ? `${source.key}.${step.list.name}` : null;
    };
    // The nodes' sizes are known (fixed cards, the loop's box from the layout): saying so, with
    // `measured`, keeps them visible and their handles measured through every edit. Without it each
    // new node object is unmeasured until the ResizeObserver reports again, and may stay hidden.
    const known = (box: { w: number; h: number }) => ({ width: box.w, height: box.h, measured: { width: box.w, height: box.h } });
    // A loop's box comes before its body's cards: React Flow wants parents first.
    const nodes: Node<CardData | GroupData>[] = [...list]
      .sort((a, b) => Number(b.type === "loop") - Number(a.type === "loop"))
      .map((n): Node<CardData | GroupData> => {
        const step = loop(n.id);
        const box = layout.groups[n.id];
        if (step && box) {
          const data: GroupData = {
            name: n.name || t("untitled"),
            title: t("canvas.forEach", { list: listName(step) ?? "…" }),
            subtitle: t("canvas.atMost", { max: step.maxIterations }),
            empty: !def.steps.some((s) => s.loopId === n.id),
            selected: n.id === selectedId,
            issues: issueCounts.get(n.id) ?? 0,
            onAdd: (type) => onAdd({ after: n.id }, type),
            onAddInside: (type) => onAdd({ loop: n.id }, type),
          };
          return { id: n.id, type: "loop", ariaLabel: data.name, position: layout.nodes[n.id]!, deletable: false, ...known(box), data };
        }
        const parent = n.loopId === undefined ? undefined : layout.groups[n.loopId];
        const at = layout.nodes[n.id]!;
        return {
          id: n.id,
          type: "card",
          ariaLabel: n.name || t("untitled"),
          // A body card sits relative to its loop's box and can't leave it.
          position: parent ? { x: at.x - parent.x, y: at.y - parent.y } : at,
          ...(parent ? { parentId: n.loopId, extent: "parent" as const } : {}),
          deletable: false,
          ...known(CARD),
          data: {
            title: n.name,
            subtitle:
              n.kind === "trigger"
                ? trigger.type === "chat"
                  ? t("canvas.chat", { agent: agentNames.get(trigger.agentId) ?? t("canvas.noAgent") })
                  : trigger.type === "schedule"
                    ? describeSchedule(trigger.cron, trigger.timezone)
                    : t("canvas.button")
                : condition(n.id)
                  ? describeCondition(t, def, condition(n.id)!)
                  : dataStep(n.id)
                    ? describeDataStep(t, dataStep(n.id)!, tableNames)
                    : (describeWait(t, def, n.id, tableNames) ?? agentNames.get(n.agentId ?? "") ?? t("canvas.chooseAgent")),
            kind: n.kind === "trigger" ? trigger.type : n.type === "condition" || n.type === "data" || n.type === "wait" ? n.type : "agent",
            selected: n.id === selectedId,
            issues: issueCounts.get(n.id) ?? 0,
            inLoop: n.loopId !== undefined,
            ...waitBranches(def, n.id),
            onAdd: (type, branch) => onAdd({ after: n.id, ...(branch ? { branch } : {}) }, type),
          },
        };
      });
    const edges: Edge<LinkData>[] = def.edges.map((e) => ({
      id: edgeId(e),
      type: "link",
      ariaLabel: t("canvas.link", { from: names.get(e.from), to: names.get(e.to) }),
      source: e.from,
      target: e.to,
      ...(e.branch ? { sourceHandle: e.branch } : {}),
      selected: edgeId(e) === selectedEdge,
      data: {
        fromName: names.get(e.from) ?? "",
        toName: names.get(e.to) ?? "",
        ...(e.branch ? { branch: e.branch, deadline: hasDeadline(def, e.from), leftover: !!timeElse(def, e.from, e.branch) } : {}),
        inLoop: loopOf(def, e.from) !== undefined,
        onAdd: (type) => onAdd({ edge: { from: e.from, to: e.to } }, type),
        onRemove: () => onChange(disconnect(def, e)),
      },
    }));
    return { nodes, edges };
  }, [def, agentNames, tableNames, selectedId, issueCounts, onAdd, onChange, selectedEdge, t, describeSchedule, touch]);

  // An inserted step makes room along its link (insert-motion.ts).
  const shown = useInsertMotion(nodes, edges);

  const box = useRef<HTMLDivElement>(null);
  const onInit = useFitOnShape(box, { nodes, edges, moving: shown.moving, touch });
  const reach = useTouchReach(box, shown);

  return (
    <div ref={box} className="relative h-full">
      <ReactFlow
        nodes={shown.nodes}
        edges={shown.edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onInit={onInit}
        onNodeClick={(_, node) => selectNode(node.id)}
        onEdgeClick={(_, edge) => setSelectedEdge(edge.id)}
        onPaneClick={() => setSelectedEdge(null)}
        onViewportChange={reach}
        onEdgesDelete={(deleted) => {
          onChange(deleted.reduce((d, e) => disconnect(d, { from: e.source, to: e.target }), def));
          setSelectedEdge(null);
        }}
        onConnect={({ source, target, sourceHandle }) => {
          // A condition's links start from its Then or Else handle.
          const branch = sourceHandle === "then" || sourceHandle === "else" ? sourceHandle : undefined;
          const result = connect(def, source, target, branch);
          if ("refused" in result) setRefusal(text(result.refused));
          else onChange(result.def);
        }}
        nodesDraggable={false}
        fitView={!touch}
        fitViewOptions={FIT}
        minZoom={MIN_ZOOM}
        maxZoom={1.5}
        aria-label={t("canvas.label")}
        {...keyboard}
      >
        <Background gap={20} size={1} color="var(--line)" />
      </ReactFlow>
      {refusal && (
        <p role="alert" className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-xl bg-fg px-4 py-2 text-[13px] text-bg shadow-pop">
          {refusal}
        </p>
      )}
    </div>
  );
}
