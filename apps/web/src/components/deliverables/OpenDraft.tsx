import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { type api, orpc } from "../../lib/api.ts";
import { type DraftFields, dropEdits, fieldsOf, keepEdits, loadEdits, parseRecipients, sameAs } from "../../lib/draft-edits.ts";
import { useFormat } from "../../lib/format.ts";
import { FormField } from "../settings/parts.tsx";
import { SendDraft } from "./SendDraft.tsx";

export type Draft = Awaited<ReturnType<typeof api.deliverables.get>>;
type Version = Draft["versions"][number];

/** The Gmail address that opens the account's drafts: a draft is finished there when Dispand can't edit or send it. */
export const gmailDrafts = (account: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#drafts`;

/** An error's words, which the page translates (`lib/api.ts`). */
const said = (error: unknown) => (error instanceof Error ? error.message : "");
const keyOf = (error: unknown) => (error as { data?: { key?: string } } | null)?.data?.key;

/** One mail draft opened in place: its review request, its fields, what the person may do with it and its versions. */
export function OpenDraft({ id, agent }: { id: string; agent: string }) {
  const { t } = useTranslation("deliverables");
  const draft = useQuery({ ...orpc.deliverables.get.queryOptions({ input: { id } }), retry: false });
  // Reading Gmail may have recorded a change (a version, a send): the card's summary is read again.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (draft.dataUpdatedAt) void queryClient.invalidateQueries({ queryKey: orpc.deliverables.ofRun.key() });
  }, [draft.dataUpdatedAt, queryClient]);
  if (draft.error && !draft.data)
    return (
      <p role="alert" className="text-[14px] text-muted">
        {t("unavailable")}
      </p>
    );
  if (!draft.data)
    return (
      <p role="status" className="text-[14px] text-muted">
        {t("checking")}
      </p>
    );
  return <Loaded d={draft.data} agent={agent} retry={() => void draft.refetch()} />;
}

function Loaded({ d, agent, retry }: { d: Draft; agent: string; retry: () => void }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const latest = d.versions[0]!;
  const content = latest.content;
  const canEdit = d.state === "draft" && d.editable && d.isSigner;
  // What this browser kept from before: shown again, with when it was last typed.
  const [kept] = useState(() => (canEdit ? loadEdits(d.id) : null));
  const [edit, setEdit] = useState<{ base: number; fields: DraftFields } | null>(kept && { base: kept.base, fields: kept.fields });
  const [restored, setRestored] = useState(kept?.at ?? null);
  const [savedAs, setSavedAs] = useState<number | null>(null);
  const editNow = useRef(edit);
  useEffect(() => {
    editNow.current = edit;
  });
  const name = (userId: string | null | undefined) => (userId ? (d.names[userId] ?? t("someone")) : t("someone"));

  // What the person typed counts as an edit only while it differs from the version it started from: typing a comma
  // after an address is no edit yet, and the field keeps it.
  const dirty = edit !== null && !!content && !sameAs(edit.fields, d.versions.find((v) => v.version === edit.base)?.content ?? content);
  const shown = edit && (dirty || edit.base === latest.version) ? edit.fields : content ? fieldsOf(content) : null;
  // The draft moved on while the person was editing an older version.
  const behind = dirty && edit.base < latest.version;
  const waits = d.stale !== undefined;

  const change = (field: keyof DraftFields, value: string) => {
    if (!content || !shown) return;
    const base = dirty ? edit.base : latest.version;
    const next = { ...shown, [field]: value };
    setSavedAs(null);
    setEdit({ base, fields: next });
    if (sameAs(next, d.versions.find((v) => v.version === base)?.content ?? content)) dropEdits(d.id);
    else keepEdits(d.id, base, next);
  };
  const discard = () => {
    dropEdits(d.id);
    setEdit(null);
    setRestored(null);
  };

  const save = useMutation(orpc.deliverables.save.mutationOptions());
  const doSave = (base: number, fields: DraftFields) =>
    save.mutate(
      {
        id: d.id,
        base,
        edit: { to: parseRecipients(fields.to), cc: parseRecipients(fields.cc), bcc: parseRecipients(fields.bcc), subject: fields.subject, body: fields.body },
      },
      {
        onSuccess: ({ version }) => {
          setSavedAs(version);
          setRestored(null);
          const typed = editNow.current;
          // Typed since the save went out: those edits stay, now on the saved version.
          if (typed && typed.fields !== fields) {
            keepEdits(d.id, version, typed.fields);
            setEdit({ base: version, fields: typed.fields });
          } else {
            dropEdits(d.id);
            setEdit(null);
          }
        },
      },
    );

  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-soft p-4 text-[14px]">
      <Header d={d} latest={latest} dirty={dirty} />
      <Notices d={d} latest={latest} retry={retry} />
      {restored !== null && dirty && (
        <p role="status" className="text-muted">
          {t("restored", { time: format.time(restored) })}
        </p>
      )}
      {d.review && <ReviewRequest d={d} agent={agent} dirty={dirty} />}
      {d.state === "draft" && content && !d.editable && <p className="text-muted">{t("readOnly")}</p>}
      {shown ? (
        canEdit ? (
          <div className="flex flex-col gap-3">
            <Field label={t("to")} id={`${d.id}-to`} value={shown.to} onChange={(v) => change("to", v)} />
            <Field label={t("cc")} id={`${d.id}-cc`} value={shown.cc} onChange={(v) => change("cc", v)} />
            <Field label={t("bcc")} id={`${d.id}-bcc`} value={shown.bcc} onChange={(v) => change("bcc", v)} />
            <Field label={t("subject")} id={`${d.id}-subject`} value={shown.subject} onChange={(v) => change("subject", v)} />
            <FormField label={t("body")} htmlFor={`${d.id}-body`}>
              <Textarea id={`${d.id}-body`} className="min-h-40" value={shown.body} onChange={(e) => change("body", e.target.value)} />
            </FormField>
          </div>
        ) : (
          <Fields shown={shown} />
        )
      ) : (
        <p role="status" className="text-muted">
          {t("removed")}
        </p>
      )}
      {behind ? (
        <div role="status" className="flex flex-col gap-2 rounded-xl bg-surface p-3">
          <p>
            {t("behind", {
              version: latest.version,
              name: latest.madeBy === "user" ? name(latest.userId) : latest.madeBy === "job" ? agent : t("gmail"),
              time: format.time(latest.createdAt),
            })}
          </p>
          <p>{t("conflict")}</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={save.isPending || waits} onClick={() => doSave(latest.version, edit.fields)}>
              {save.isPending ? t("saving") : t("useMine")}
            </Button>
            <Button variant="secondary" disabled={save.isPending} onClick={discard}>
              {t("useVersion", { version: latest.version })}
            </Button>
          </div>
        </div>
      ) : (
        dirty && (
          <div className="flex flex-wrap gap-2">
            <Button disabled={save.isPending || waits} onClick={() => doSave(edit.base, edit.fields)}>
              {save.isPending ? t("saving") : t("save")}
            </Button>
            <Button variant="secondary" disabled={save.isPending} onClick={discard}>
              {t("discard")}
            </Button>
          </div>
        )
      )}
      {save.error && (
        <p role="alert" className="text-danger">
          {said(save.error)}
          {keyOf(save.error) === "deliverables.changed" && ` ${t("kept")}`}
        </p>
      )}
      {savedAs !== null && !dirty && d.state === "draft" && (
        <p role="status" className="text-muted">
          {t("savedAs", { version: savedAs })}
        </p>
      )}
      <Send d={d} latest={latest} dirty={dirty} />
      <Versions d={d} agent={agent} />
    </div>
  );
}

function Field({ label, id, value, onChange }: { label: string; id: string; value: string; onChange: (value: string) => void }) {
  return (
    <FormField label={label} htmlFor={id}>
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} />
    </FormField>
  );
}

/** A draft Dispand doesn't edit: as it is, to read and copy. */
function Fields({ shown }: { shown: DraftFields }) {
  const { t } = useTranslation("deliverables");
  const row = (label: string, value: string) =>
    value && (
      <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
        <dt className="w-16 shrink-0 text-[13px] font-medium text-muted">{label}</dt>
        <dd className="min-w-0 break-words">{value}</dd>
      </div>
    );
  return (
    <dl className="flex flex-col gap-2 rounded-xl bg-surface p-3">
      {row(t("to"), shown.to)}
      {row(t("cc"), shown.cc)}
      {row(t("bcc"), shown.bcc)}
      {row(t("subject"), shown.subject)}
      <dd className="whitespace-pre-wrap break-words">{shown.body}</dd>
    </dl>
  );
}

function Header({ d, latest, dirty }: { d: Draft; latest: Version; dirty: boolean }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div className="min-w-0">
        <p className="break-words font-medium">{d.account}</p>
        <p className="text-[13px] text-muted">{dirty ? t("unsaved") : t("savedVersion", { version: latest.version, time: format.time(latest.createdAt) })}</p>
      </div>
      {d.state === "draft" && (
        <a className="inline-flex min-h-11 items-center font-medium text-accent hover:underline" href={gmailDrafts(d.account)} target="_blank" rel="noreferrer">
          {t("openInGmail")}
        </a>
      )}
    </div>
  );
}

/** What is wrong with Gmail or the draft right now, in its own sentence: edits are kept through each. */
function Notices({ d, latest, retry }: { d: Draft; latest: Version; retry: () => void }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const kept = d.editable && d.isSigner ? ` ${t("kept")}` : "";
  const signer = d.signer?.name ?? t("someone");
  const stale =
    d.stale === "signIn"
      ? d.isSigner
        ? t("signInYou", { account: d.account })
        : d.signer
          ? t("signInOther", { name: signer, account: d.account })
          : t("signInNobody", { account: d.account })
      : d.stale === "unreachable"
        ? t("unreachable", { version: latest.version, time: format.time(latest.createdAt) })
        : d.stale === "otherAccount"
          ? t("otherAccount", { account: d.account })
          : d.stale === "noTool"
            ? t("noTool")
            : d.stale === "held"
              ? t("held")
              : null;
  const done =
    d.state === "sent"
      ? t("sent", { time: d.sentAt ? format.time(d.sentAt) : "" })
      : d.state === "sentElsewhere"
        ? t("sentElsewhere", { time: d.sentAt ? format.time(d.sentAt) : "" })
        : d.state === "gone"
          ? t("gone")
          : null;
  return (
    <>
      {done && (
        <p role="status" className="font-medium">
          {done}
        </p>
      )}
      {stale && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="min-w-0 break-words">
            {stale}
            {d.stale === "unreachable" || d.stale === "signIn" || d.stale === "otherAccount" ? kept : ""}
          </p>
          {d.stale === "unreachable" && (
            <Button variant="secondary" size="sm" onClick={retry}>
              {t("retry")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

/** The review request of the draft: who asked, which version, and the two ways to answer, never with unsaved edits. */
function ReviewRequest({ d, agent, dirty }: { d: Draft; agent: string; dirty: boolean }) {
  const { t } = useTranslation("deliverables");
  const latest = d.versions[0]!;
  const review = d.review!;
  const [feedback, setFeedback] = useState("");
  const [asking, setAsking] = useState(false);
  const field = useId();
  const answer = useMutation(orpc.deliverables.answerReview.mutationOptions());
  const blocked = dirty || d.stale !== undefined || answer.isPending;
  return (
    <section aria-label={t("review")} className="flex flex-col gap-2 rounded-xl bg-surface p-3">
      <p className="font-medium">
        {d.isAddressee ? t("asked", { agent }) : t("askedOther", { agent, name: (review.addresseeId && d.names[review.addresseeId]) || t("someoneElse") })}
      </p>
      {review.message && <p className="whitespace-pre-wrap break-words text-muted">{review.message}</p>}
      {review.version !== latest.version && <p className="text-muted">{t("newer", { version: latest.version, asked: review.version })}</p>}
      {d.isAddressee && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={blocked}
              aria-describedby={`${field}-hint`}
              onClick={() => answer.mutate({ questionId: review.questionId, version: latest.version, decision: "reviewed" })}
            >
              {t("markReviewed")}
            </Button>
            <Button variant="secondary" disabled={blocked} aria-expanded={asking} onClick={() => setAsking((a) => !a)}>
              {t("requestChanges")}
            </Button>
          </div>
          <p id={`${field}-hint`} className="text-[13px] text-muted">
            {dirty ? t("saveToAnswer") : t("reviewHint", { version: latest.version })}
          </p>
          {asking && (
            <div className="flex flex-col gap-2">
              <FormField label={t("whatChange")} htmlFor={`${field}-feedback`}>
                <Textarea id={`${field}-feedback`} value={feedback} onChange={(e) => setFeedback(e.target.value)} maxLength={10_000} />
              </FormField>
              <div>
                <Button
                  disabled={blocked || !feedback.trim()}
                  onClick={() => answer.mutate({ questionId: review.questionId, version: latest.version, decision: "changes", feedback })}
                >
                  {t("sendFeedback", { agent })}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      {answer.error && (
        <p role="alert" className="text-danger">
          {said(answer.error)}
        </p>
      )}
    </section>
  );
}

/** Send, apart from Save, or why this person can't. */
function Send({ d, latest, dirty }: { d: Draft; latest: Version; dirty: boolean }) {
  const { t } = useTranslation("deliverables");
  if (d.state !== "draft" || !latest.content) return null;
  if (!d.editable) return <p className="text-muted">{t("sendFromGmail")}</p>;
  if (!d.isSigner)
    return (
      <p className="text-muted">
        {d.signer ? t("onlySigner", { name: d.signer.name ?? t("someone"), account: d.account }) : t("nobodySigner", { account: d.account })}
      </p>
    );
  return (
    <div className="flex flex-col items-start gap-1 pt-2">
      <SendDraft d={d} latest={latest} disabled={dirty || d.stale !== undefined} />
      {dirty && <p className="text-[13px] text-muted">{t("saveToSend")}</p>}
    </div>
  );
}

/** Newest first: who made each version, when, and what was decided on it. */
function Versions({ d, agent }: { d: Draft; agent: string }) {
  const { t } = useTranslation("deliverables");
  const format = useFormat();
  const who = (v: Version): ReactNode => {
    const time = format.time(v.createdAt);
    if (v.madeBy === "mailbox") return t("versionGmail", { version: v.version, time });
    const by = v.madeBy === "job" ? agent : (d.names[v.userId ?? ""] ?? t("someone"));
    return t(v.madeBy === "job" && v.version === 1 ? "versionCreated" : "versionSaved", { version: v.version, name: by, time });
  };
  const decision = (v: Version) => {
    const r = v.review;
    if (!r) return null;
    const by = r.by?.type === "user" ? (d.names[r.by.userId] ?? t("someone")) : t("someone");
    if (r.state === "reviewed") return t("decisionReviewed", { name: by });
    if (r.state === "changes") return r.feedback ? t("decisionChangesWith", { name: by, feedback: r.feedback }) : t("decisionChanges", { name: by });
    return null;
  };
  return (
    <section aria-label={t("versions")}>
      <h4 className="mb-1 text-[13px] font-medium text-muted">{t("versions")}</h4>
      <ul className="flex flex-col gap-1 [&>li]:rounded-xl [&>li:nth-child(odd)]:bg-row [&>li]:px-3 [&>li]:py-2">
        {d.versions.map((v) => (
          <li key={v.version} className="break-words">
            {who(v)}
            {decision(v) && <span className="block text-muted">{decision(v)}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
