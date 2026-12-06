import { expect, test } from "vitest";
import { ReceivedInputs } from "./inputs.ts";

test("a session's inputs are taken once, in order: a copy is dropped, a gap is refused", () => {
  const inputs = new ReceivedInputs();
  expect(inputs.take("s", 1, true)).toBe("take");
  expect(inputs.take("s", 1, true)).toBe("duplicate");
  expect(inputs.take("s", 2, false)).toBe("take");
  expect(inputs.take("s", 2, false)).toBe("duplicate");
  expect(inputs.take("s", 4, false)).toBe("gap");
  expect(inputs.listed()).toEqual([{ id: "s", received: 2 }]);
  expect(inputs.take("s", 3, false)).toBe("take");
});

test("a start is taken past any number; another input of a session not held isn't", () => {
  const inputs = new ReceivedInputs();
  expect(inputs.take("s", 3, false)).toBe("unheld");
  // A resume's start comes after numbers the server retired.
  expect(inputs.take("s", 7, true)).toBe("take");
  expect(inputs.take("s", 8, false)).toBe("take");
  expect(inputs.take("s", 8, true)).toBe("duplicate");
  // A later start of a session still held (a personal worker retiring) takes it over.
  expect(inputs.take("s", 10, true)).toBe("take");
  expect(inputs.listed()).toEqual([{ id: "s", received: 10 }]);
});

test("a session is held until each of its taken starts has ended", () => {
  const inputs = new ReceivedInputs();
  inputs.take("s", 1, true);
  inputs.take("s", 4, true);
  inputs.end("s");
  expect(inputs.listed()).toEqual([{ id: "s", received: 4 }]);
  inputs.end("s");
  expect(inputs.listed()).toEqual([]);
  expect(inputs.take("s", 5, false)).toBe("unheld");
});
