import type { Edge, Node } from "@xyflow/react";
import { useEffect, useState } from "react";

// A step inserted into the workflow makes room along its link: the cards around it glide to their
// new places (and their links with them, being drawn from the cards), the new link fades in and the
// new card settles in. Natural deceleration, no bounce; nothing waits for it.

/** The timings, in ms. */
export const INSERT = { move: 265, linkDelay: 100, link: 160, cardDelay: 108, card: 175 };
const TOTAL = Math.max(INSERT.move, INSERT.linkDelay + INSERT.link, INSERT.cardDelay + INSERT.card);
/** Above this many nodes an insert re-lays the graph at once: a large graph stays steady. */
export const STEADY_ABOVE = 24;

/** A CSS cubic-bezier as a function of progress (0 to 1): its x solved by bisection, its y returned. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const at = (t: number, a: number, b: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return (x: number) => {
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 24; i++) {
      const cx = at(t, x1, x2);
      if (Math.abs(cx - x) < 1e-5) break;
      if (cx < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return at(t, y1, y2);
  };
}
/** The shell's deceleration (Stem's leaves), and the plain ease-out of a fade. */
export const decelerate = cubicBezier(0.16, 1, 0.3, 1);
const easeOut = cubicBezier(0, 0, 0.58, 1);
const progress = (elapsed: number, delay: number, duration: number) => Math.min(1, Math.max(0, (elapsed - delay) / duration));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

type Motion<N extends Node> = { from: Map<string, N>; card: string; links: Set<string> };

const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The nodes and edges to draw this frame: the given ones, except while an insert plays. `moving` is
 * true from the render that starts it, so the view can ease to the new graph with it.
 */
export function useInsertMotion<N extends Node, E extends Edge>(nodes: N[], edges: E[]) {
  // The graph's shape: the arrays themselves are new on most renders.
  const shape = `${nodes.map((n) => n.id).join()}|${edges.map((e) => e.id).join()}`;
  const [seen, setSeen] = useState({ shape, nodes, edges });
  const [motion, setMotion] = useState<Motion<N> | null>(null);
  const [elapsed, setElapsed] = useState(0);

  // An insert is one node more and none gone; the first graph (the page's load) never plays.
  if (seen.shape !== shape) {
    setSeen({ shape, nodes, edges });
    const before = new Map(seen.nodes.map((n) => [n.id, n]));
    const added = nodes.filter((n) => !before.has(n.id));
    if (added.length === 1 && nodes.length === before.size + 1 && nodes.length <= STEADY_ABOVE && !reduced()) {
      const links = new Set(seen.edges.map((e) => e.id));
      setMotion({ from: before, card: added[0]!.id, links: new Set(edges.filter((e) => !links.has(e.id)).map((e) => e.id)) });
      setElapsed(0);
    } else {
      // Anything else (a removal, a link, an insert into a large graph) ends one still playing.
      setMotion(null);
    }
  }

  useEffect(() => {
    if (!motion) return;
    let start: number | null = null;
    let frame = requestAnimationFrame(function tick(now) {
      start ??= now;
      if (now - start >= TOTAL) {
        setMotion(null);
        return;
      }
      setElapsed(now - start);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [motion]);

  if (!motion) return { nodes, edges, moving: false };
  const k = decelerate(progress(elapsed, 0, INSERT.move));
  const card = decelerate(progress(elapsed, INSERT.cardDelay, INSERT.card));
  const link = easeOut(progress(elapsed, INSERT.linkDelay, INSERT.link));
  return {
    moving: true,
    nodes: nodes.map((n): N => {
      if (n.id === motion.card) return { ...n, style: { ...n.style, opacity: card, scale: `${lerp(0.975, 1, card)}` } };
      const was = motion.from.get(n.id);
      if (!was || was.parentId !== n.parentId) return n;
      const moved = { ...n, position: { x: lerp(was.position.x, n.position.x, k), y: lerp(was.position.y, n.position.y, k) } };
      // A loop's box grows (or shrinks) with its body.
      if (was.width === undefined || n.width === undefined || was.height === undefined || n.height === undefined) return moved;
      const width = lerp(was.width, n.width, k);
      const height = lerp(was.height, n.height, k);
      return { ...moved, width, height, measured: { width, height } };
    }),
    edges: edges.map((e): E => (motion.links.has(e.id) ? { ...e, style: { ...e.style, opacity: link } } : e)),
  };
}
