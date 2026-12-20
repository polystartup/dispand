// @vitest-environment jsdom
import { addStep, defaultWorkflowDef, type WorkflowDef } from "@dispand/domain/workflows/model";
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { INSERT } from "./insert-motion.ts";

// The view, not the drawing: React Flow is a stand-in that hands the canvas its instance.
const view = { fitView: vi.fn(async () => true), setViewport: vi.fn(async () => true) };
vi.mock("@xyflow/react", async (actual) => ({
  ...(await actual<typeof import("@xyflow/react")>()),
  ReactFlow: ({ onInit }: { onInit: (instance: typeof view) => void }) => {
    useEffect(() => onInit(view), [onInit]);
    return null;
  },
}));
const { Canvas } = await import("./Canvas.tsx");

let reduce = false;
beforeEach(() => {
  reduce = false;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("reduce") && reduce,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as never;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const one = addStep(defaultWorkflowDef("n_start"), { after: "n_start" }, "n_a", "agent");
const inserted = addStep(one, { edge: { from: "n_start", to: "n_a" } }, "n_b", "agent");
const canvas = (def: WorkflowDef) => (
  <div style={{ width: 800, height: 600 }}>
    <Canvas
      def={def}
      agentNames={new Map()}
      tableNames={new Map()}
      selectedId={null}
      issueCounts={new Map()}
      onSelect={() => {}}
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
