import { type Cell, cellText, type FieldSchema } from "@dispand/domain/data/fields";
import { visibleText } from "@dispand/domain/visible-text";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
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

/** The row a change names, when it names one: an update's, or the first a delete names. */
const rowOf = (call: Call) => {
  const input = call.input as Input;
  return call.call === "rows_update" ? input.id : call.call === "rows_delete" ? input.ids?.[0] : undefined;
};

/**
 * One call a page asked for, as a line: the change, its table and row, and each value it writes, read with the reader's rights.
 * Every word is Dispand's, from the stored call; a row or table they can't read says so and is never guessed (`hidden`).
 */
function Change({ call, askedAt, requester }: { call: Call; askedAt: Date; requester: string }) {
  const { t } = useTranslation("questions");
  const input = call.input as Input;
  const rowId = rowOf(call);
  const row = useQuery({ ...orpc.rows.get.queryOptions({ input: { id: rowId ?? "" } }), enabled: !!rowId, retry: false });
  const tableId = input.tableId ?? row.data?.tableId;
  const table = useQuery({ ...orpc.tables.get.queryOptions({ input: { id: tableId ?? "" } }), enabled: !!tableId, retry: false });
  if (rowId && isNotFound(row.error)) return <li>{t("pageRequest.rowGone")}</li>;
  // A row or table refused to the reader is named as such, never guessed.
  if (row.error || table.error) return <li>{t("pageRequest.unreadable")}</li>;
  if (!table.data || (rowId && !row.data)) return <li className="text-muted">{t("pageRequest.loading")}</li>;
  const fields = table.data.fields as FieldSchema[];
  const field = (key: string) => fields.find((f) => f.id === key) ?? fields.find((f) => f.name === key);
  const text = (f: FieldSchema | undefined, value: Cell | undefined) =>
    value == null || value === "" ? t("pageRequest.empty") : f ? cellText(f, value) : String(value);
  const primary = fields[0];
  const title = (primary && row.data && text(primary, row.data.values[primary.id] as Cell)) || t("pageRequest.untitled");
  const what =
    call.call === "rows_create"
      ? t("pageRequest.add", { table: table.data.name })
      : call.call === "rows_update"
        ? t("pageRequest.change", { table: table.data.name, row: title })
        : t("pageRequest.delete", { table: table.data.name, row: title, count: input.ids?.length ?? 1 });
  const changed = row.data && new Date(row.data.updatedAt) > new Date(askedAt);
  return (
    <li>
      {changed && <p className="text-[13px] text-warning">{t("pageRequest.rowChanged", { name: requester })}</p>}
      <p>{what}</p>
      {Object.entries(input.values ?? {}).length > 0 && (
        <ul className="ml-4 list-disc">
          {Object.entries(input.values ?? {}).map(([key, value]) => {
            const f = field(key);
            const now = row.data && f ? (row.data.values[f.id] as Cell | undefined) : undefined;
            return (
              <li key={key}>
                {row.data
                  ? t("pageRequest.valueFromTo", { field: f?.name ?? key, from: text(f, now), to: text(f, value) })
                  : t("pageRequest.value", { field: f?.name ?? key, to: text(f, value) })}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

/**
 * A page's request in its addressee's Inbox (`questions.pageRequests`): who asked, from which page, what their yes and their no
 * change, the page's note quoted after Dispand's lines, and Approve and Decline. The change is made with the reader's rights when
 * they answer, even with the page closed. A request whose calls they can't read shows none of it, and only Decline (`hidden`).
 */
export function PageRequestItem({ request, onDone }: { request: PageRequestEntry; onDone?: OnDone }) {
  const { t } = useTranslation("questions");
  const format = useFormat();
  const id = useId();
  const requester = visibleText(request.requesterName ?? t("pageRequest.someone"));
  const page = visibleText(request.pageTitle);
  const pending = request.status === "pending";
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
  const decide = (decision: "allow" | "deny") => answer.mutate({ questionId: request.id, answer: { kind: "permission", decision } });
  const state =
    request.status === "pending"
      ? null
      : request.status === "expired"
        ? t("pageRequest.state.withdrawn")
        : request.answer?.kind === "permission" && request.answer.decision === "allow"
          ? t("pageRequest.state.approved")
          : t("pageRequest.state.declined");
  return (
    <article aria-label={t("pageRequest.label", { requester, page })} className="rounded-3xl bg-paper p-4 sm:p-6 shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("pageRequest.tag")}</span>
        <span>{format.dateTime(request.askedAt)}</span>
      </p>
      <h3 tabIndex={-1} className="text-[15px] font-medium">
        {t("pageRequest.title", { requester, page })}
      </h3>
      {request.hidden ? (
        <p className="mt-2 text-[14px]">{t("pageRequest.hidden")}</p>
      ) : (
        <>
          <h4 className="mt-3 text-[14px] font-medium">{t("pageRequest.ifApprove")}</h4>
          <ul className="mt-1 flex flex-col gap-1 text-[14px]">
            <Change call={request.yes!} askedAt={request.askedAt} requester={requester} />
          </ul>
          <h4 className="mt-3 text-[14px] font-medium">{t("pageRequest.ifDecline")}</h4>
          {request.no ? (
            <ul className="mt-1 flex flex-col gap-1 text-[14px]">
              <Change call={request.no} askedAt={request.askedAt} requester={requester} />
            </ul>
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
      {pending ? (
        <>
          <p className="mt-3 text-[13px] text-muted">{t("pageRequest.rights")}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <Button
              className={control}
              disabled={request.hidden || answer.isPending}
              aria-describedby={request.hidden ? `${id}-why` : undefined}
              onClick={() => decide("allow")}
            >
              {t("pageRequest.approve")}
            </Button>
            <Button variant="outline" className={control} disabled={answer.isPending} onClick={() => decide("deny")}>
              {t("pageRequest.decline")}
            </Button>
            <Button variant="ghost" asChild className={control}>
              <Link to="/p/$pageId" params={{ pageId: request.pageId }}>
                {t("pageRequest.open")}
              </Link>
            </Button>
          </div>
          {request.hidden && (
            <p id={`${id}-why`} className="mt-2 text-[13px] text-muted">
              {t("pageRequest.hiddenWhy")}
            </p>
          )}
          {answer.isError && !answeredFirst(answer.error) && (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              {refusal(answer.error, t("pageRequest.failed"))}
            </p>
          )}
        </>
      ) : (
        <p className="mt-3 text-[13px] text-muted">{state}</p>
      )}
    </article>
  );
}
