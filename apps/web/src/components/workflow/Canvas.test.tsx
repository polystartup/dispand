// @vitest-environment jsdom
import { addStep, defaultWorkflowDef, type WorkflowDef } from "@dispand/domain/workflows/model";
import { act, cleanup, render } from "@testing-library/react";
import { type ReactNode, useEffect } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { INSERT } from "./insert-motion.ts";

// The view, not the drawing: React Flow is a stand-in that hands the canvas its instance.
const view = { fitView: vi.fn(async () => true), setViewport: vi.fn(async () => true), getViewport: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })) };
// What the stand-in draws: the buttons and handles whose touch areas the canvas sizes.
let drawing: ReactNode = null;
// What the canvas gave React Flow last: its steps and links, and what a click or a key on them does.
type Flow = {
  nodes: { id: string; ariaLabel: string }[];
  edges: { id: string; selected: boolean }[];
  onNodeClick: (event: unknown, node: { id: string }) => void;
  onEdgeClick: (event: unknown, edge: { id: string }) => void;
  onPaneClick: () => void;
  onKeyDown: (event: { target: Element; key: string; preventDefault: () => void }) => void;
};
let flow: Flow;
vi.mock("@xyflow/react", async (actual) => ({
  ...(await actual<typeof import("@xyflow/react")>()),
  ReactFlow: (props: Flow & { onInit: (instance: typeof view) => void }) => {
    flow = props;
    const { onInit } = props;
    useEffect(() => onInit(view), [onInit]);
    return drawing;
  },
}));
const { Canvas } = await import("./Canvas.tsx");
const { ReadOnlyCanvas } = await import("./AddStepMenu.tsx");

let reduce = false;
let coarse = false;
beforeEach(() => {
  reduce = false;
  coarse = false;
  drawing = null;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("reduce") ? reduce : query.includes("coarse") && coarse,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as never;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const one = addStep(defaultWorkflowDef("n_start"), { after: "n_start" }, "n_a", "agent");
const inserted = addStep(one, { edge: { from: "n_start", to: "n_a" } }, "n_b", "agent");
const onSelect = vi.fn();
const canvas = (def: WorkflowDef) => (
  <div style={{ width: 800, height: 600 }}>
    <Canvas
      def={def}
      agentNames={new Map()}
      tableNames={new Map()}
      selectedId={null}
      issueCounts={new Map()}
      onSelect={onSelect}
      onAdd={() => {}}
      onChange={() => {}}
    />
  </div>
);

test("the view fits the graph on load, and eases to the new graph with an insert", () => {
  const { rerender } = render(canvas(one));
  expect(view.fitView).toHaveBeenCalled();
  expect(view.setViewport).not.toHaveBeenCalled();
  rerender(canvas(inserted));
  expect(view.setViewport).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ zoom: expect.any(Number) }),
    expect.objectContaining({ duration: INSERT.move }),
  );
});

test("with reduced motion an insert fits the view at once", () => {
  reduce = true;
  const { rerender } = render(canvas(one));
  view.fitView.mockClear();
  rerender(canvas(inserted));
  expect(view.setViewport).not.toHaveBeenCalled();
  expect(view.fitView).toHaveBeenCalledOnce();
});

// The graph is taller than the 300px screen: at the touch minimum zoom, it is panned.
function screen(height: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
}

test("on a touch screen a graph bigger than the screen opens at its trigger, and an edit leaves the pan where it is", () => {
  coarse = true;
  screen(300);
  const { rerender } = render(canvas(one));
  expect(view.fitView).not.toHaveBeenCalled();
  expect(view.setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ zoom: 0.85, y: 24 }), undefined);
  view.setViewport.mockClear();
  rerender(canvas(inserted));
  expect(view.setViewport).not.toHaveBeenCalled();
  // An edit that leaves the graph out of view goes back to the trigger.
  view.getViewport.mockReturnValue({ x: 0, y: -9000, zoom: 1 });
  rerender(canvas(one));
  expect(view.setViewport).toHaveBeenCalledOnce();
});

test("on a touch screen a button's area stops at the middle of the way to the next, and at a link handle's edge", () => {
  coarse = true;
  const at = (el: HTMLElement) => ({ x: Number(el.dataset.x), y: Number(el.dataset.y), width: Number(el.dataset.w), height: Number(el.dataset.w) }) as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return at(this);
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return Number(this.dataset.w);
  });
  // The rects are the top-left corners: the centers are (110, 110), (110, 130) and (110, 90).
  drawing = (
    <>
      <button className="touch-area" data-testid="a" data-x="100" data-y="100" data-w="20" />
      <button className="touch-area" data-x="100" data-y="120" data-w="20" />
      <span className="react-flow__handle" data-x="105" data-y="85" data-w="10" />
    </>
  );
  const { getByTestId } = render(canvas(one));
  const style = getByTestId("a").style;
  expect(style.getPropertyValue("--down")).toBe("10px");
  expect(style.getPropertyValue("--up")).toBe("15px");
  expect(style.getPropertyValue("--left")).toBe("22px");
  expect(style.getPropertyValue("--right")).toBe("22px");
});

const focused = (tag: string, className: string, id?: string) => {
  const element = document.createElement(tag);
  element.className = className;
  if (id) element.setAttribute("data-id", id);
  return element;
};
const press = (target: Element, key: string) => {
  const preventDefault = vi.fn();
  act(() => flow.onKeyDown({ target, key, preventDefault }));
  return preventDefault;
};

test("a click on a step selects it, and on a link or the empty pane selects no step", () => {
  render(canvas(one));
  act(() => flow.onNodeClick(null, { id: "n_a" }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("n_a");
  act(() => flow.onEdgeClick(null, { id: flow.edges[0]!.id }));
  expect(flow.edges[0]!.selected).toBe(true);
  act(() => flow.onPaneClick());
  expect(flow.edges[0]!.selected).toBe(false);
});

test("Enter and Space on a focused step select it, and on a focused link select the link", () => {
  render(canvas(one));
  expect(press(focused("div", "react-flow__node", "n_a"), "Enter")).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenLastCalledWith("n_a");
  expect(press(focused("div", "react-flow__node", "n_start"), " ")).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenLastCalledWith("n_start");
  const link = flow.edges[0]!.id;
  expect(press(focused("g", "react-flow__edge", link), "Enter")).toHaveBeenCalledOnce();
  expect(flow.edges[0]!.selected).toBe(true);
  // Selecting a step takes the link's selection away.
  press(focused("div", "react-flow__node", "n_a"), "Enter");
  expect(flow.edges[0]!.selected).toBe(false);
});

test("other keys, other places and a button inside a card keep their own keys", () => {
  render(canvas(one));
  onSelect.mockClear();
  expect(press(focused("div", "react-flow__node", "n_a"), "a")).not.toHaveBeenCalled();
  expect(press(focused("div", "react-flow__node"), "Enter")).not.toHaveBeenCalled();
  expect(press(focused("button", "", "n_a"), "Enter")).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

test("every step has a name for screen readers: its own, or Untitled; a loop's too", () => {
  const withLoop = addStep(one, { after: "n_a" }, "n_l", "loop");
  render(canvas(withLoop));
  expect(flow.nodes.map((n) => n.ariaLabel).every((label) => label.length > 0)).toBe(true);
  expect(flow.nodes.find((n) => n.id === "n_l")!.ariaLabel).toBeTruthy();
});

test("a wait for a row or a change has its Else named for the deadline, on its card and its link; a wait for a time doesn't", () => {
  let def = addStep(defaultWorkflowDef("n_start"), { after: "n_start" }, "n_wait", "wait");
  def = addStep(def, { after: "n_wait", branch: "else" }, "n_late", "agent");
  const deadline = () => ({
    card: (flow.nodes.find((n) => n.id === "n_wait") as unknown as { data: { deadline: boolean } }).data.deadline,
    link: (flow.edges.find((e) => e.id.includes("n_late")) as unknown as { data: { deadline: boolean } }).data.deadline,
  });
  const { rerender } = render(canvas(def));
  expect(deadline()).toEqual({ card: true, link: true });
  rerender(
    canvas({
      ...def,
      steps: def.steps.map((s) =>
        s.id === "n_wait" ? { id: s.id, key: s.key, type: "wait", name: s.name, waitFor: "time", at: { type: "value", value: "" } } : s,
      ),
    }),
  );
  expect(deadline()).toEqual({ card: false, link: false });
});

test("a wait for a time shows no Else, unless a saved link still leaves from it", () => {
  const time = (def: WorkflowDef): WorkflowDef => ({
    ...def,
    steps: def.steps.map((s) =>
      s.id === "n_wait" ? { id: s.id, key: s.key, type: "wait", name: s.name, waitFor: "time", at: { type: "value", value: "" } } : s,
    ),
  });
  const branches = () => (flow.nodes.find((n) => n.id === "n_wait") as unknown as { data: { branches: string[] } }).data.branches;
  const def = addStep(defaultWorkflowDef("n_start"), { after: "n_start" }, "n_wait", "wait");
  const { rerender } = render(canvas(time(def)));
  expect(branches()).toEqual(["then"]);
  rerender(canvas(time(addStep(def, { after: "n_wait", branch: "else" }, "n_late", "agent"))));
  expect(branches()).toEqual(["then", "else"]);
  expect((flow.nodes.find((n) => n.id === "n_wait") as unknown as { data: { leftover: boolean } }).data.leftover).toBe(true);
  // Its link takes no step either, and can still be removed.
  expect((flow.edges.find((e) => e.id.includes("n_late")) as unknown as { data: { leftover: boolean } }).data.leftover).toBe(true);
});

test("a canvas only to read links nothing and removes nothing: a click on a step still opens it", () => {
  render(<ReadOnlyCanvas.Provider value>{canvas(one)}</ReadOnlyCanvas.Provider>);
  // React Flow then calls neither `onConnect` nor `onEdgesDelete`.
  const given = flow as Flow & { nodesConnectable?: boolean; deleteKeyCode?: null };
  expect([given.nodesConnectable, given.deleteKeyCode]).toEqual([false, null]);
  act(() => flow.onNodeClick({}, { id: "n_a" }));
  expect(onSelect).toHaveBeenCalledWith("n_a");
});
