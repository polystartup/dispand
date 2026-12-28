import { expect, test } from "vitest";
import {
  BROWSER_WATCH_PROTOCOL,
  MAX_FRAME_BASE64,
  OLDEST_PROTOCOL_VERSION,
  parseRunnerMessage,
  parseServerMessage,
  PROTOCOL_VERSION,
  ProtocolError,
} from "./index.ts";

const frame = { type: "browser.frame", sessionId: "s1", jpeg: "/9j/4AAQ", origin: "http://localhost:3000" };
const parsed = (over: Record<string, unknown> = {}) => parseRunnerMessage(JSON.stringify({ ...frame, ...over }));

test("a browser frame: a JPEG in base64 within its bound and an origin, either left out; nothing else named comes through", () => {
  expect(parsed()).toEqual(frame);
  expect(parsed({ jpeg: undefined, origin: undefined })).toEqual({ type: "browser.frame", sessionId: "s1" });
  expect(parsed({ url: "http://localhost:3000/secret" })).toEqual(frame);
  expect(parsed({ jpeg: "A".repeat(MAX_FRAME_BASE64) }).type).toBe("browser.frame");
  for (const bad of ["A".repeat(MAX_FRAME_BASE64 + 4), "not base64!", 1]) expect(() => parsed({ jpeg: bad })).toThrow(ProtocolError);
  expect(() => parsed({ origin: "x".repeat(301) })).toThrow(ProtocolError);
});

test("a watch lasts 0 to 60 seconds, in whole seconds", () => {
  const watch = (seconds: unknown) => parseServerMessage(JSON.stringify({ type: "browser.watch", sessionId: "s1", seconds }));
  expect(watch(0)).toEqual({ type: "browser.watch", sessionId: "s1", seconds: 0 });
  expect(watch(60)).toMatchObject({ seconds: 60 });
  for (const bad of [-1, 61, 1.5, "5"]) expect(() => watch(bad)).toThrow(ProtocolError);
});

test("a browser watch is sent only to runners that take it: the hub still takes older ones", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(BROWSER_WATCH_PROTOCOL);
  expect(OLDEST_PROTOCOL_VERSION).toBeLessThan(BROWSER_WATCH_PROTOCOL);
});
