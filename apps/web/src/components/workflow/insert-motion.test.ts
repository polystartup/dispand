// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import type { Edge, Node } from "@xyflow/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { INSERT, STEADY_ABOVE, useInsertMotion } from "./insert-motion.ts";

const card = (id: string, y: number): Node => ({ id, position: { x: 0, y }, data: {} });
const link = (from: string, to: string): Edge => ({ id: `${from}->${to}`, source: from, target: to });
// Trigger → Draft, then a step inserted between them pushes Draft down.
const before = { nodes: [card("t", 0), card("d", 136)], edges: [link("t", "d")] };
const after = { nodes: [card("t", 0), card("d", 272), card("r", 136)], edges: [link("t", "r"), link("r", "d")] };
const ys = (nodes: Node[]) => Object.fromEntries(nodes.map((n) => [n.id, n.position.y]));

let reduce = false;
beforeEach(() => {
  reduce = false;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("reduce") && reduce,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as never;
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
});
afterEach(() => vi.useRealTimers());

const mount = () => renderHook(({ g }) => useInsertMotion(g.nodes, g.edges), { initialProps: { g: before } });

test("the first graph shows as it is: nothing plays on load", () => {
  const { result } = renderHook(() => useInsertMotion(after.nodes, after.edges));
  expect(result.current.moving).toBe(false);
  expect(result.current.nodes).toBe(after.nodes);
});

test("an insert starts where the cards were, makes room with a natural deceleration, and settles on the new graph", () => {
  const { result, rerender } = mount();
  rerender({ g: after });
  expect(result.current.moving).toBe(true);
  // The first frame: the cards still where they were, the new card and links not shown yet.
  expect(ys(result.current.nodes)).toEqual({ t: 0, d: 136, r: 136 });
  expect(result.current.nodes.find((n) => n.id === "r")?.style).toMatchObject({ opacity: 0, scale: "0.975" });
  expect(result.current.edges.map((e) => e.style?.opacity)).toEqual([0, 0]);

  // Halfway through the move, more than half the way: it decelerates.
  act(() => {
    vi.advanceTimersByTime(INSERT.move / 2);
  });
  const y = result.current.nodes.find((n) => n.id === "d")!.position.y;
  expect(y).toBeGreaterThan(136 + 136 * 0.75);
  expect(y).toBeLessThan(272);

  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(result.current.moving).toBe(false);
  expect(result.current.nodes).toBe(after.nodes);
  expect(result.current.edges).toBe(after.edges);
});

test("with reduced motion the new graph shows at once", () => {
  reduce = true;
  const { result, rerender } = mount();
  rerender({ g: after });
  expect(result.current.moving).toBe(false);
  expect(result.current.nodes).toBe(after.nodes);
});

test("new arrays of the same graph (most renders) play nothing and never loop", () => {
  // As the canvas gives them: new arrays on every render, its own included.
  const { result, rerender } = renderHook(() =>
    useInsertMotion(
      before.nodes.map((n) => ({ ...n })),
      [...before.edges],
    ),
  );
  rerender();
  expect(result.current.moving).toBe(false);
});

test("a large graph stays steady, and so does anything but a single insert", () => {
  const many = (n: number) => ({ nodes: Array.from({ length: n }, (_, i) => card(`n${i}`, i * 136)), edges: [] as Edge[] });
  const big = renderHook(({ g }) => useInsertMotion(g.nodes, g.edges), { initialProps: { g: many(STEADY_ABOVE) } });
  big.rerender({ g: many(STEADY_ABOVE + 1) });
  expect(big.result.current.moving).toBe(false);

  const { result, rerender } = mount();
  // An edit of a step (same nodes) and a removal play nothing.
  rerender({ g: { nodes: before.nodes.map((n) => ({ ...n })), edges: before.edges } });
  expect(result.current.moving).toBe(false);
  rerender({ g: { nodes: [card("t", 0)], edges: [] } });
  expect(result.current.moving).toBe(false);
});

test("a change that isn't an insert ends one still playing", () => {
  const { result, rerender } = mount();
  rerender({ g: after });
  expect(result.current.moving).toBe(true);
  rerender({ g: { nodes: after.nodes.slice(0, 2), edges: [] } });
  expect(result.current.moving).toBe(false);
});
