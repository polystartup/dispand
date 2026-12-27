import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";
import { visibleText } from "@dispand/domain/visible-text";
import { useMutation, useQueries } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { answeredFirst, isNotFound, type OnDone, refusal } from "../../lib/refusal.ts";

export type PageRequestEntry = Awaited<ReturnType<typeof api.questions.pageRequests>>[number];
type Call = NonNullable<PageRequestEntry["yes"]>;
type Input = { id?: string; ids?: string[]; tableId?: string; values?: Record<string, Cell> };

/** Each control full width on a phone, stacked, and at least 44 px tall there. */
const control = "min-h-11 w-full sm:min-h-0 sm:w-auto";

/** The rows a change names: an update's, or every one a delete names. */
const rowsOf = (call: Call | null) => {
  const input = (call?.input ?? {}) as Input;
  return call?.call === "rows_update" && input.id ? [input.id] : call?.call === "rows_delete" ? [...new Set(input.ids ?? [])] : [];
};

/**
 * What a call a page asked for changes, as lines read with the reader's rights: its table, each row it names with how it stands
 * now, and each value it writes. `ready` once every row and table it names is read: until then, and when one is gone or
 * refused, nothing that makes the call may be pressed. Every word is Dispand's, hidden characters written out (`visibleText`).
 */
function usePreview(call: Call | null, askedAt: Date, requester: string): { ready: boolean; lines: ReactNode } {
  const { t } = useTranslation("questions");
  const input = (call?.input ?? {}) as Input;
  const ids = rowsOf(call);
  const rows = useQueries({ queries: ids.map((id) => ({ ...orpc.rows.get.queryOptions({ input: { id } }), retry: false })) });
  const tableIds = [...new Set([...(input.tableId ? [input.tableId] : []), ...rows.flatMap((r) => (r.data ? [r.data.tableId] : []))])];
  const tables = useQueries({ queries: tableIds.map((id) => ({ ...orpc.tables.get.queryOptions({ input: { id } }), retry: false })) });
  if (!call) return { ready: true, lines: null };
  if (rows.some((r) => isNotFound(r.error))) return { ready: false, lines: <li>{t("pageRequest.rowGone")}</li> };
  // A row or table refused to the reader is named as such, never guessed.
  if (rows.some((r) => r.error) || tables.some((r) => r.error)) return { ready: false, lines: <li>{t("pageRequest.unreadable")}</li> };
  // Read again after an answer changed rows: nothing is pressed on what it showed before.
  if (rows.some((r) => !r.data || r.isFetching) || tables.some((r) => !r.data) || tableIds.length === 0)
    return { ready: false, lines: <li className="text-muted">{t("pageRequest.loading")}</li> };
  const tableOf = (id: string) => tables[tableIds.indexOf(id)]!.data!;
  const fieldsOf = (id: string) => tableOf(id).fields as FieldSchema[];
  const text = (f: FieldSchema | undefined, value: Cell | undefined) =>
    visibleText(value == null || value === "" ? t("pageRequest.empty") : f ? cellText(f, value) : String(value));
  const titleOf = (row: (typeof rows)[number]["data"] & object) => {
    const primary = fieldsOf(row.tableId)[0];
    return (primary && text(primary, row.values[primary.id])) || t("pageRequest.untitled");
  };
  const changed = (row: { updatedAt: Date }) =>
    new Date(row.updatedAt) > new Date(askedAt) && <p className="text-[13px] text-warning">{t("pageRequest.rowChanged", { name: requester })}</p>;
  if (call.call === "rows_delete")
    return {
      ready: true,
      lines: rows.map(({ data: row }) => (
        <li key={row!.id}>
          {changed(row!)}
          <p>{t("pageRequest.delete", { table: visibleText(tableOf(row!.tableId).name), row: titleOf(row!) })}</p>
          <p className="text-[13px] text-muted">{t("pageRequest.deleteLinks")}</p>
        </li>
      )),
    };
  const row = rows[0]?.data;
  const tableId = row?.tableId ?? input.tableId!;
  const fields = fieldsOf(tableId);
  const field = (key: string) => fields.find((f) => f.id === key) ?? fields.find((f) => f.name === key);
  const table = visibleText(tableOf(tableId).name);
  return {
    ready: true,
    lines: (
      <li>
        {row && changed(row)}
        <p>{row ? t("pageRequest.change", { table, row: titleOf(row) }) : t("pageRequest.add", { table })}</p>
        {Object.keys(input.values ?? {}).length > 0 && (
          <ul className="ml-4 list-disc">
            {Object.entries(input.values ?? {}).map(([key, value]) => {
              const f = field(key);
              const name = visibleText(f?.name ?? key);
              return (
                <li key={key}>
                  {row
                    ? t("pageRequest.valueFromTo", { field: name, from: text(f, f ? row.values[f.id] : undefined), to: text(f, value) })
                    : t("pageRequest.value", { field: name, to: text(f, value) })}
                </li>
              );
            })}
          </ul>
        )}
      </li>
    ),
  };
}

/**
 * A page's request in its addressee's Inbox (`questions.pageRequests`): who asked, from which page, what their yes and their no
 * change, the page's note quoted after Dispand's lines, and Approve and Decline. The change is made with the reader's rights when
 * they answer, even with the page closed. A request whose calls they can't read shows none of it: only a decline that changes
 * nothing is offered then (`hidden`). Once settled, it says how it ended, and reads no row again.
 */
export function PageRequestItem({ request, onDone }: { request: PageRequestEntry; onDone?: OnDone }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const id = useId();
  const requester = visibleText(request.requesterName ?? t("pageRequest.someone"));
  const page = visibleText(request.pageTitle);
  const pending = request.status === "pending";
  const yes = usePreview(pending ? request.yes : null, request.askedAt, requester);
  const no = usePreview(pending ? request.no : null, request.askedAt, requester);
  const answer = useMutation(
    orpc.questions.answer.mutationOptions({
      onSuccess: (_done, input) =>
        onDone?.(t(input.answer.kind === "permission" && input.answer.decision === "allow" ? "pageRequest.said.approved" : "pageRequest.said.declined")),
      onError: (error) => {
        const by = answeredFirst(error);
        if (by) onDone?.(by, true);
      },
    }),
  );
  const stop = useMutation(orpc.questions.stopPageRequests.mutationOptions({ onSuccess: () => onDone?.(t("pageRequest.said.stopped", { page })) }));
  const resume = useMutation(orpc.questions.resumePageRequests.mutationOptions());
  const decide = (decision: "allow" | "deny") => answer.mutate({ questionId: request.id, answer: { kind: "permission", decision } });
  // Hidden: a yes is never theirs to make, nor a no that changes anything.
  const mayApprove = !request.hidden && yes.ready;
  const mayDecline = request.hidden ? !request.declineChanges : no.ready;
  const why = request.hidden ? (request.declineChanges ? t("pageRequest.hiddenNoAnswer") : t("pageRequest.hiddenWhy")) : null;
  // A team's request another of its people settled says who.
  const by = request.answeredByName === null ? undefined : visibleText(request.answeredByName);
  const state =
    request.status === "expired"
      ? t("pageRequest.state.withdrawn")
      : request.answer?.kind === "permission" && request.answer.decision === "allow"
        ? by === undefined
          ? t("pageRequest.state.approved")
          : t("pageRequest.state.approvedBy", { name: by })
        : by === undefined
          ? t("pageRequest.state.declined")
          : t("pageRequest.state.declinedBy", { name: by });
  return (
    <article aria-label={t("pageRequest.label", { requester, page })} className="rounded-3xl bg-paper p-4 sm:p-6 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("pageRequest.tag")}</span>
        <span>{format.dateTime(request.askedAt)}</span>
      </p>
      <h3 tabIndex={-1} className="text-[15px] font-medium">
        {t("pageRequest.title", { requester, page })}
      </h3>
      {request.teamName !== null && <p className="mt-1 text-[13px] text-muted">{t("pageRequest.team", { team: visibleText(request.teamName) })}</p>}
      {!pending ? (
        <>
          <p className="mt-3 text-[13px] text-muted">{state}</p>
          {request.stopped && (
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <p className="text-[13px]">{t("pageRequest.stoppedNow")}</p>
              <Button variant="outline" className={control} disabled={resume.isPending} onClick={() => resume.mutate({ pageId: request.pageId })}>
                {t("pageRequest.resume")}
              </Button>
            </div>
          )}
          {resume.isError && (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              {refusal(resume.error, t("pageRequest.failed"))}
            </p>
          )}
        </>
      ) : (
        <>
          {request.hidden ? (
            <p className="mt-2 text-[14px]">{t("pageRequest.hidden")}</p>
          ) : (
            <>
              <h4 className="mt-3 text-[14px] font-medium">{t("pageRequest.ifApprove")}</h4>
              <ul className="mt-1 flex flex-col gap-1 text-[14px]">{yes.lines}</ul>
              <h4 className="mt-3 text-[14px] font-medium">{t("pageRequest.ifDecline")}</h4>
              {request.no ? (
                <ul className="mt-1 flex flex-col gap-1 text-[14px]">{no.lines}</ul>
              ) : (
                <p className="mt-1 text-[14px]">{t("pageRequest.nothing")}</p>
              )}
              {request.note && (
                <figure className="mt-3">
                  <figcaption className="text-[13px] text-muted">{t("pageRequest.note")}</figcaption>
                  {/* The page's own words: plain, quoted, after Dispand's lines. */}
                  <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-line pl-3 text-[14px]">{visibleText(request.note)}</blockquote>
                </figure>
              )}
            </>
          )}
          <p className="mt-3 text-[13px] text-muted">{t("pageRequest.rights")}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <Button
              className={control}
              disabled={!mayApprove || answer.isPending || stop.isPending}
              aria-describedby={why ? `${id}-why` : undefined}
              onClick={() => decide("allow")}
            >
              {t("pageRequest.approve")}
            </Button>
            <Button
              variant="outline"
              className={control}
              disabled={!mayDecline || answer.isPending || stop.isPending}
              aria-describedby={why && !mayDecline ? `${id}-why` : undefined}
              onClick={() => decide("deny")}
            >
              {t("pageRequest.decline")}
            </Button>
            <Button variant="ghost" asChild className={control}>
              <Link to="/p/$pageId" params={{ pageId: request.pageId }}>
                {t("pageRequest.open")}
              </Link>
            </Button>
            <Button
              variant="ghost"
              className={control}
              disabled={stop.isPending || answer.isPending}
              aria-describedby={`${id}-stop`}
              onClick={() => stop.mutate({ questionId: request.id })}
            >
              {t("pageRequest.stop")}
            </Button>
          </div>
          <p id={`${id}-stop`} className="sr-only">
            {t("pageRequest.stopWhat")}
          </p>
          {why && (
            <p id={`${id}-why`} className="mt-2 text-[13px] text-muted">
              {why}
            </p>
          )}
          {stop.isError && (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              {refusal(stop.error, t("pageRequest.failed"))}
            </p>
          )}
          {answer.isError && !answeredFirst(answer.error) && (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              {refusal(answer.error, t("pageRequest.failed"))}
            </p>
          )}
        </>
      )}
    </article>
  );
}
