import type { api } from "../../lib/api.ts";

export type DownloadRow = Awaited<ReturnType<typeof api.audit.download>>["rows"][number];
/** The server's cap (`AUDIT_DOWNLOAD`, which the page can't import: it holds the database code); `more` says it was hit. */
export type FileFormat = "csv" | "jsonl";

/** The columns of both files, the same in every language. */
const COLUMNS = ["time_utc", "actor_kind", "actor_name", "action", "resource_kind", "resource_id", "result", "trace_id"] as const;

const record = (r: DownloadRow): Record<(typeof COLUMNS)[number], string | null> => ({
  time_utc: r.at,
  actor_kind: r.actorType,
  actor_name: r.actorName,
  action: r.action,
  resource_kind: r.resourceType,
  resource_id: r.resourceId,
  result: r.result,
  trace_id: r.traceId,
});

/** A cell a spreadsheet would run as a formula gets a leading `'`; one with a comma, quote or line break is quoted. */
function cell(value: string | null): string {
  const text = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** UTF-8 with a byte-order mark (the `Blob` encodes it), so a spreadsheet reads accents right. */
export const csvOf = (rows: DownloadRow[]) =>
  `\uFEFF${[COLUMNS.join(","), ...rows.map((r) => Object.values(record(r)).map(cell).join(","))].join("\r\n")}\r\n`;

export const jsonLinesOf = (rows: DownloadRow[]) => rows.map((r) => `${JSON.stringify(record(r))}\n`).join("");

/** `audit-<workspace's name as a slug, 60 characters at most>-<UTC day>`, `-newest-10000` when more matched, and the extension. */
export function fileName(workspaceName: string, day: Date, format: FileFormat, capped: boolean) {
  const slug =
    workspaceName
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "workspace";
  return `audit-${slug}-${day.toISOString().slice(0, 10)}${capped ? "-newest-10000" : ""}.${format}`;
}
