// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test, vi } from "vitest";
import { createI18n } from "../../lib/i18n.ts";
import { runnerRow } from "../../test/fixtures.ts";
import type { Runner } from "./HarnessSheet.tsx";
import { DiskLow, RunnerDisk } from "./RunnerDisk.tsx";

const NOW = Date.parse("2026-12-20T10:00:00Z");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Disk = NonNullable<Runner["disk"]>;

/** What the sheet's block and the list row's warning say of a runner, line by line, its spaces made plain. */
function shown({ status = "online", language = "en", ...disk }: Partial<Disk> & { status?: "online" | "offline"; language?: "en" | "fr" } = {}, none = false) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const report = { freeBytes: 12e9, totalBytes: 40e9, runsBytes: 3.1e9, keepRunsDays: 90, reportedAt: new Date(NOW - 2 * 3_600_000).toISOString(), ...disk };
  const runner = { ...runnerRow(), status, disk: none ? null : report } as Runner;
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <RunnerDisk runner={runner} />
      <div data-testid="row">
        <DiskLow runner={runner} />
      </div>
    </I18nextProvider>,
  );
  const plain = (el: Element) => el.textContent.replace(/\s/g, " ");
  const block = screen.getByRole("region", { name: language === "fr" ? "Disque" : "Disk" });
  return { lines: [...block.querySelectorAll("p")].map(plain), row: plain(screen.getByTestId("row")) };
}

test("a reported disk says what is free, what the run folders hold and that cleanup is on, with no warning", () => {
  expect(shown()).toEqual({ lines: ["12 GB free of 40 GB", "Run folders: 3.1 GB", "Run folders unused for 90 days are removed."], row: "" });
  expect(document.querySelector(".text-danger")).toBeNull();
});

test("cleanup off says how to turn it on, linking to the docs", () => {
  expect(shown({ keepRunsDays: null }).lines[2]).toBe(
    "Cleanup is off: old run folders stay on the machine. To turn it on, set keepRunsDays in the runner's config.json.",
  );
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/polystartup/dispand/blob/main/docs/user/runners/config.md#keeprunsdays");
});

test("under 10 % free, the row and the block both say so in words and in the danger colour; at 10 % neither does", () => {
  expect(shown({ freeBytes: 4e9 })).toMatchObject({ lines: { length: 3 }, row: "" });
  cleanup();
  const low = shown({ freeBytes: 1.8e9 });
  expect(low.row).toBe("Disk almost full: 1.8 GB free");
  expect(low.lines.slice(0, 2)).toEqual(["1.8 GB free of 40 GB", "Jobs on this runner may fail when the disk is full."]);
  expect([...document.querySelectorAll(".text-danger")].map((el) => el.textContent)).toEqual(["1.8 GB free of 40 GB", "Disk almost full: 1.8 GB free"]);
});

test("a runner that never reported its disk says only that, never zeros", () => {
  expect(shown({}, true)).toEqual({ lines: ["This runner hasn't reported its disk. Update it to see it."], row: "" });
});

test("run folders not measured yet are said so, never 0 kB", () => {
  expect(shown({ runsBytes: null }).lines.slice(0, 2)).toEqual(["12 GB free of 40 GB", "Run folders: not measured yet"]);
  cleanup();
  expect(shown({ runsBytes: null, language: "fr" }).lines[1]).toBe("Dossiers d’exécution : pas encore mesurés");
});

test("an offline runner's last figures say when they came", () => {
  expect(shown({ status: "offline" }).lines).toEqual([
    "12 GB free of 40 GB",
    "Run folders: 3.1 GB",
    "Run folders unused for 90 days are removed.",
    "Reported 2 hours ago",
  ]);
});

test("sizes go from kilobytes to terabytes, with one decimal under 10", () => {
  expect(shown({ freeBytes: 9.96e11, totalBytes: 2e12, runsBytes: 0 }).lines.slice(0, 2)).toEqual(["996 GB free of 2.0 TB", "Run folders: 0 kB"]);
  cleanup();
  expect(shown({ freeBytes: 9.96e9, runsBytes: 4.2e6, keepRunsDays: 1 }).lines).toEqual([
    "10 GB free of 40 GB",
    "Run folders: 4.2 MB",
    "Run folders unused for 1 day are removed.",
  ]);
});

test("in French, with its units and its number format", () => {
  const low = shown({ language: "fr", freeBytes: 1.8e9, keepRunsDays: null, status: "offline" });
  expect(low.row).toBe("Disque presque plein : 1,8 Go libres");
  expect(low.lines).toEqual([
    "1,8 Go libres sur 40 Go",
    "Les Jobs de ce runner peuvent échouer quand le disque est plein.",
    "Dossiers d’exécution : 3,1 Go",
    "Le nettoyage est désactivé : les anciens dossiers d’exécution restent sur la machine. Pour l’activer, définissez keepRunsDays dans le config.json du runner.",
    "Indiqué il y a 2 heures",
  ]);
});
