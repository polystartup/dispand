// @module-tag long-running
import { expect, test } from "vitest";
import { CELL_LIMITS, MAX_FIELDS } from "../data/fields.ts";
import { heldBytes } from "./checks.ts";
import { MOST_HELD_OPENING } from "./envelope.ts";
import { MAX_HELD_BYTES, MAX_RECORD_CHARACTERS, MOST_HELD, recordsEntry } from "./format.ts";
import { readArchive } from "./read.ts";
import type { SetupRecord } from "./setup.ts";
import { DATA, setup, written } from "./test-fixture.ts";
import { manifestOf } from "./test-support.ts";

const MIB = 2 ** 20;

test("what the reader holds is the sum of its ceilings, which leaves the app the 220 MB it uses of the heap of a container of 1 GB", () => {
  expect(536e6 - MOST_HELD).toBeGreaterThan(220e6);
  // With what a passphrase takes, outside the heap: beside the 320 MB the process has with the app at rest.
  expect(MOST_HELD_OPENING - MOST_HELD).toBe(256 * MIB);
  expect(2 ** 30 - MOST_HELD_OPENING).toBeGreaterThan(320e6);
  // Of all records together, by how many of each kind the manifest says there are.
  expect(heldBytes({ rows: 1_000_000 }, 0)).toBe(8_000_000);
  expect(heldBytes({ rows: 1_000_000, items: 10 }, 10)).toBe(8_000_000 + 10 * 8 + 10 * 15 + 10 * 30);
  // A step with its Job, two runner's sessions and its folder, and what there is one of while steps are checked.
  expect(heldBytes({ steps: 10, sessions: 10, messages: 10, questions: 10, proposals: 10 }, 0)).toBe(10 * (57 + 12 + 12 + 16 + 12) + 10 * 30);
});

test("two of the largest records, one after the other, are never held at once", async () => {
  const more = MAX_FIELDS - DATA.fields.filter((f) => f.tableId === "t1").length;
  const texts = Array.from({ length: more }, (_, i) => ({
    ...{ id: `f${i + 10}`, ownerId: null, tableId: "t1", name: `Text ${i}`, type: "long-text" as const, choices: [], position: i + 3, referencesTableId: null },
  }));
  const cells = Object.fromEntries(texts.map(({ id }) => [id, "漢".repeat(CELL_LIMITS["long-text"])]));
  const [change] = setup().changes;
  const changes: SetupRecord<"changes">[] = ["ch1", "ch2", "ch3"].map((id) => ({ ...change!, id, before: cells, after: cells }));
  const archive = await written({ changes }, texts);
  const used = () => {
    globalThis.gc!();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };
  // What the writer let go of is free only once its last promises are.
  await new Promise((resolve) => setTimeout(resolve, 100));
  used();
  let least = used();
  let most = 0;
  let chunks = 0;
  const read = await readArchive({
    entries: () => archive.entries(),
    async *open(name) {
      for await (const chunk of archive.open(name)) {
        yield chunk;
        if (name !== recordsEntry("changes") || ++chunks % 200 !== 0) continue;
        const now = used();
        least = Math.min(least, now);
        most = Math.max(most, now - least);
      }
    },
  });
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { counts, choices } = manifestOf(archive);
  expect(heldBytes(counts, choices)).toBeLessThan(MAX_HELD_BYTES / 1000);
  // One alone is 2 bytes for each of its 39 million characters.
  expect(most / MIB).toBeGreaterThan(60);
  expect(most / MIB).toBeLessThan((2 * MAX_RECORD_CHARACTERS) / MIB + 16);
});
