// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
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
vi.mock("react-grid-layout", async (original) => ({
  ...(await original<typeof import("react-grid-layout")>()),
  useContainerWidth: () => ({ width: size.useWidth(), containerRef: { current: null }, mounted: true }),
}));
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
