import { expect, test } from "vitest";
import { nextCell } from "./grid-keys.ts";

const size = { rows: 3, cols: 4 };

test("arrows clamp at the edges", () => {
  expect(nextCell({ row: 0, col: 0 }, "ArrowUp", size)).toEqual({ row: 0, col: 0 });
  expect(nextCell({ row: 0, col: 0 }, "ArrowLeft", size)).toEqual({ row: 0, col: 0 });
  expect(nextCell({ row: 2, col: 3 }, "ArrowDown", size)).toEqual({ row: 2, col: 3 });
  expect(nextCell({ row: 2, col: 3 }, "ArrowRight", size)).toEqual({ row: 2, col: 3 });
  expect(nextCell({ row: 1, col: 1 }, "ArrowDown", size)).toEqual({ row: 2, col: 1 });
  expect(nextCell({ row: 1, col: 1 }, "Enter", size)).toEqual({ row: 2, col: 1 });
});

test("Tab wraps to the next row's first cell", () => {
  expect(nextCell({ row: 0, col: 2 }, "Tab", size)).toEqual({ row: 0, col: 3 });
  expect(nextCell({ row: 0, col: 3 }, "Tab", size)).toEqual({ row: 1, col: 0 });
  expect(nextCell({ row: 2, col: 3 }, "Tab", size)).toEqual({ row: 2, col: 3 });
  expect(nextCell({ row: 1, col: 0 }, "ShiftTab", size)).toEqual({ row: 0, col: 3 });
  expect(nextCell({ row: 0, col: 0 }, "ShiftTab", size)).toEqual({ row: 0, col: 0 });
});

test("Home and End go to the row's ends, with Ctrl to the grid's", () => {
  expect(nextCell({ row: 1, col: 2 }, "Home", size)).toEqual({ row: 1, col: 0 });
  expect(nextCell({ row: 1, col: 2 }, "End", size)).toEqual({ row: 1, col: 3 });
  expect(nextCell({ row: 1, col: 2 }, "CtrlHome", size)).toEqual({ row: 0, col: 0 });
  expect(nextCell({ row: 1, col: 2 }, "CtrlEnd", size)).toEqual({ row: 2, col: 3 });
});

test("Page Up and Page Down move ten rows and clamp at the edges", () => {
  const long = { rows: 30, cols: 4 };
  expect(nextCell({ row: 5, col: 2 }, "PageDown", long)).toEqual({ row: 15, col: 2 });
  expect(nextCell({ row: 25, col: 2 }, "PageDown", long)).toEqual({ row: 29, col: 2 });
  expect(nextCell({ row: 15, col: 2 }, "PageUp", long)).toEqual({ row: 5, col: 2 });
  expect(nextCell({ row: 5, col: 2 }, "PageUp", long)).toEqual({ row: 0, col: 2 });
});
