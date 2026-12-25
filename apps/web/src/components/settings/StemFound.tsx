import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { ReleaseNotes, type UpdateReleaseNotes } from "./PluginUpdate.tsx";

export type Found = NonNullable<Awaited<ReturnType<typeof api.plugins.list>>[number]["found"]>;
type Line = NonNullable<Awaited<ReturnType<typeof api.plugins.list>>[number]["history"]>[number];

/** The row's line for a newer version Stem reads or read: reading, changes for people, or nothing (silent). */
export function FoundLine({ found }: { found: Found | null }) {
  const { t } = useTranslation("plugins");
  if (!found) return null;
  const version = found.version ?? "";
  const line =
    found.status === "reading"
      ? t("row.reading", { version })
      : found.status !== "drafted" || found.people.length === 0
        ? null
        : found.people.length === 1
          ? t("row.foundOne", { version, name: found.people[0] })
          : t("row.found", { version, count: found.people.length });
  return line && <p className="text-[13px] font-medium text-warning">{line}</p>;
}

/** The update screen's lead: what Stem found, when it is about the version offered, then the author's release notes. */
export function FoundAndNotes({ id, preview }: { id: string; preview: { sha: string; releaseNotes: UpdateReleaseNotes } }) {
  const found = useQuery(orpc.plugins.list.queryOptions()).data?.find((p) => p.id === id)?.found;
  return (
    <>
      {found?.sha === preview.sha && <StemFound found={found} />}
      <ReleaseNotes notes={preview.releaseNotes} />
    </>
  );
}

/**
 * "What Stem found", above the release notes of an update: each use of what changed, with its owner, and whom a fix will
 * be asked of once it is installed. Shown when Stem drafted fixes or couldn't read; a reading that found nothing to
 * change, or nothing used, stays silent.
 */
export function StemFound({ found }: { found: Found }) {
  const { t, i18n } = useTranslation("plugins");
  if (found.status !== "drafted" && found.status !== "failed") return null;
  const people = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(found.people);
  return (
    <section aria-labelledby="stem-found" className="space-y-2 rounded-2xl bg-soft px-4 py-3">
      <h3 id="stem-found" className="text-[13px] font-medium">
        {t("found.title")}
      </h3>
      {found.people.length > 0 && <p className="text-[13px] text-muted">{t("found.lead", { version: found.version ?? "", people })}</p>}
      <ul className="space-y-1 text-[13px]">
        {found.uses.map((u) => (
          <li key={`${u.kind}:${u.name}:${u.owner ?? ""}`}>{u.owner ? t("found.item", { item: u.name, owner: u.owner }) : u.name}</li>
        ))}
      </ul>
      {found.status === "failed" && (
        <p className="text-[13px] text-danger">{t("found.failed", { version: found.version ?? "", reason: found.reason ?? "failed" })}</p>
      )}
    </section>
  );
}

/**
 * A plugin's history, folded under one line, for managers (read from Audit, as only they see it): each update, by whom or by
 * itself, and per version Stem read, what it found, who approved or declined their change, and which change was dropped.
 */
export function History({ lines }: { lines: Line[] | null }) {
  const { t, i18n } = useTranslation("plugins");
  const format = useFormat();
  if (!lines?.length) return null;
  const list = (names: string[]) => new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(names);
  const said = (line: Line): string[] => {
    const version = line.version ?? "";
    if (line.kind === "updated") {
      const name = line.by ?? t("history.someone");
      if (line.auto) return [line.version ? t("history.updatedAuto", { version }) : t("history.updatedAutoNoVersion")];
      return [line.version ? t("history.updated", { version, name }) : t("history.updatedNoVersion", { name })];
    }
    const found =
      line.status === "nothingUsed"
        ? t("history.nothingUsed", { version })
        : line.status === "nothingToChange"
          ? t("history.nothingToChange", { version })
          : line.status === "failed"
            ? t("history.failed", { version, reason: line.reason ?? "failed" })
            : line.people.length
              ? t("history.proposed", { version, names: list(line.people) })
              : t("history.proposedDropped", { version });
    return [
      found,
      ...(line.noNotes ? [t("history.noNotes")] : []),
      ...(line.decided.length ? [line.decided.map((d) => t(`history.${d.decision}`, { name: d.name })).join(" · ")] : []),
      ...line.dropped.map((d) => t("history.dropped", { name: d.name, item: d.item })),
    ];
  };
  return (
    <details className="text-[13px]">
      <summary className="cursor-pointer text-muted">{t("history.title")}</summary>
      <ol className="mt-2 space-y-1.5">
        {lines.map((line, i) => (
          <li key={i} className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
            <time dateTime={new Date(line.at).toISOString()} className="shrink-0 text-faint sm:w-28">
              {format.date(line.at)}
            </time>
            <span className="min-w-0">
              {said(line).map((text, j) => (
                <span key={j} className="block">
                  {text}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
