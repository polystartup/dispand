import type { EntryRead, ScanAsk } from "@dispand/domain";
import { afterEach, expect, test, vi } from "vitest";
import { devPluginScans } from "./dev-plugin-scans.ts";

const read = {} as EntryRead;
const ask = (entryName: string, more: Partial<ScanAsk> = {}): ScanAsk => ({
  organizationId: "org",
  marketplaceUrl: "https://example.com/m.git",
  entryName,
  sha: "a".repeat(40),
  listed: true,
  ...more,
});

afterEach(() => vi.useRealTimers());

test("the stand-in answers by a word of the entry's name, and asks nothing through scanOf", async () => {
  const scans = devPluginScans();
  expect(await scans.scanOf("d0")).toBeNull();
  const verdict = async (name: string) => {
    const s = await scans.stateOf(`d-${name}`, read, ask(name));
    return s.status === "scanned" ? s.verdict : s.status;
  };
  expect(await verdict("has-malware")).toBe("malicious");
  expect(await verdict("a-warning")).toBe("warnings");
  expect(await verdict("some-notes")).toBe("notes");
  expect(await verdict("clean")).toBe("clean");
  expect(await verdict("failed")).toBe("failed");
  expect(await verdict("limited")).toBe("limited");
  expect(await verdict("other")).toBe("pending");
  expect((await scans.stateOf("d-up", read, ask("clean", { installed: "old" }))).status).toBe("pending");
  expect((await scans.scanOf("d-has-malware"))?.status).toBe("scanned");
  expect(await scans.latestScanned("https://example.com/m.git", "x")).toBeNull();
  expect(await scans.malicious(["d-has-malware", "d-clean", "d0"])).toEqual(new Set(["d-has-malware"]));
  expect(await scans.blocked("https://example.com/m.git", "has-malware")).toBe(true);
  expect(await scans.blocked("https://example.com/m.git", "clean")).toBe(false);
});

test("`soon`, `late` and Scan again finish after a few seconds", async () => {
  vi.useFakeTimers();
  const scans = devPluginScans();
  expect((await scans.stateOf("s", read, ask("soon"))).status).toBe("pending");
  expect((await scans.stateOf("l", read, ask("late"))).status).toBe("pending");
  expect((await scans.stateOf("f", read, ask("failed"))).status).toBe("failed");
  expect((await scans.stateOf("f", read, ask("failed", { again: true }))).status).toBe("pending");
  vi.advanceTimersByTime(7000);
  const soon = await scans.scanOf("s");
  expect(soon?.status === "scanned" && soon.verdict).toBe("warnings");
  const late = await scans.scanOf("l");
  expect(late?.status === "scanned" && late.verdict).toBe("malicious");
  const again = await scans.scanOf("f");
  expect(again?.status === "scanned" && again.verdict).toBe("clean");
});
