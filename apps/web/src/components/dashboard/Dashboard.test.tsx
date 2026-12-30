// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";

const grid = vi.hoisted(() => ({ broken: true }));
vi.mock("../../lib/api.ts", async () => (await import("../../test/fake-api.ts")).apiModule());
vi.mock("../widgets/GridWidget.tsx", () => ({
  GridWidget: ({ widget }: { widget: { title: string } }) => {
    if (grid.broken && widget.title === "Broken") throw new Error("secret detail");
    return <p>{widget.title} shown</p>;
  },
}));
// The other widget types load their own queries: this test only needs grids.
vi.mock("../widgets/TableWidget.tsx", () => ({ TableWidget: () => null }));
vi.mock("../widgets/TriggerWidget.tsx", () => ({ TriggerWidget: () => null }));
vi.mock("../widgets/WorkflowFormWidget.tsx", () => ({ WorkflowFormWidget: () => null }));
// The page's width, set by the test: jsdom lays nothing out.
const size = vi.hoisted(() => ({ useWidth: (): number => 1280 }));
// The grid's last props, to do what a drag or a resize does: jsdom has no pointer to drag with.
const shown = vi.hoisted(() => ({ props: undefined as undefined | { onDragStop: (layout: unknown) => void; onResizeStop: (layout: unknown) => void } }));
vi.mock("react-grid-layout", async (original) => {
  const library = await original<typeof import("react-grid-layout")>();
  return {
    ...library,
    useContainerWidth: () => ({ width: size.useWidth(), containerRef: { current: null }, mounted: true }),
    GridLayout: (props: React.ComponentProps<typeof library.GridLayout>) => {
      shown.props = props as never;
      return <library.GridLayout {...props} />;
    },
  };
});
const { fake } = await import("../../test/fake-api.ts");
const { Dashboard } = await import("./Dashboard.tsx");

afterEach(cleanup);

const at = { x: 0, y: 0, w: 4, h: 4 };
const widget = (id: string, title: string) => ({ id, type: "grid", title, layout: { lg: at, md: at, sm: at, xs: at, xxs: at } }) as never;

test("a widget that throws while rendering fails alone, and its retry renders it again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard pageId="p" widgets={[widget("w1", "Broken"), widget("w2", "Fine")]} editing={false} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Fine shown")).toBeTruthy();
  expect((await screen.findByRole("alert")).textContent).toContain("This widget failed to load.");
  expect(screen.queryByText(/secret detail/)).toBeNull();
  grid.broken = false;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Broken shown")).toBeTruthy();
});

test("a page narrowed to the phone's grid and widened again at once settles on the wide one", async () => {
  // React only warns of an endless loop of effects: thrown, it ends the test instead of hanging it.
  const errors = vi.spyOn(console, "error").mockImplementation((message) => {
    if (String(message).startsWith("Maximum update depth")) throw new Error("endless updates");
  });
  let resize!: (width: number) => void;
  size.useWidth = () => {
    const [width, setWidth] = useState(1280);
    resize = setWidth;
    // Wide again before the grid has finished with the phone's width.
    useEffect(() => {
      if (width === 360) setWidth(1280);
    }, [width]);
    return width;
  };
  const wide = { x: 0, y: 0, w: 6, h: 4 };
  const narrow = { ...wide, w: 1 };
  const one = { id: "w1", type: "grid", title: "Fine", layout: { lg: wide, md: wide, sm: narrow } } as never;
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard pageId="p" widgets={[one]} editing={false} />
    </QueryClientProvider>,
  );
  const before = container.querySelector<HTMLElement>(".react-grid-item")!.style.width;
  act(() => resize(360));
  expect(errors).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLElement>(".react-grid-item")!.style.width).toBe(before);
});

const dragged = (x: number) => [{ i: "w1", x, y: 0, w: 6, h: 4, minW: 1, minH: 3 }];

test("a drag or a resize that moves a widget is saved for this width, and one that doesn't isn't", async () => {
  size.useWidth = () => 1280;
  const saveLayout = fake.widgets.saveLayout.mockResolvedValue(undefined as never);
  const wide = { x: 0, y: 0, w: 6, h: 4 };
  const one = { id: "w1", type: "grid", title: "Fine", layout: { lg: wide, md: wide, sm: wide } } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard pageId="p" widgets={[one]} editing />
    </QueryClientProvider>,
  );
  act(() => shown.props!.onDragStop(dragged(0)));
  expect(saveLayout).not.toHaveBeenCalled();
  act(() => shown.props!.onDragStop(dragged(2)));
  await waitFor(() => expect(saveLayout).toHaveBeenCalledTimes(1));
  expect(saveLayout.mock.calls[0]![0]).toEqual({ pageId: "p", layouts: { lg: [{ i: "w1", x: 2, y: 0, w: 6, h: 4 }] } });
  // The kept position is what the page compares with next: the same place again, by a resize, saves nothing.
  act(() => shown.props!.onResizeStop(dragged(2)));
  expect(saveLayout).toHaveBeenCalledTimes(1);
});

test("layouts stored by react-grid-layout 2.4 (gaps, a widget far below) render where they did, in the same pixels", () => {
  size.useWidth = () => 1280;
  const pos = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
  const stored = [pos(0, 0, 6, 4), pos(6, 5, 6, 4), pos(0, 9, 12, 10), pos(2, 30, 4, 3)];
  const widgets = stored.map((p, n) => ({ id: `w${n}`, type: "grid", title: `W${n}`, layout: { lg: p, md: p, sm: p } }) as never);
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard pageId="p" widgets={widgets} editing={false} />
    </QueryClientProvider>,
  );
  // Measured with 2.4.0 on the same layouts: the grid closes the gaps upward (y 5 → 0, 9 → 4, 30 → 14).
  const boxes = [...container.querySelectorAll<HTMLElement>(".react-grid-item")].map((e) => [e.id, e.style.transform, e.style.width, e.style.height]);
  expect(boxes).toEqual([
    ["widget-w0", "translate(10px,0px)", "620px", "236px"],
    ["widget-w1", "translate(650px,0px)", "620px", "236px"],
    ["widget-w2", "translate(10px,256px)", "1260px", "620px"],
    ["widget-w3", "translate(223px,896px)", "407px", "172px"],
  ]);
});
