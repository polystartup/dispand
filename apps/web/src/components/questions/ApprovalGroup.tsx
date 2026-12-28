import { visibleDeep } from "@dispand/domain/visible-text";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { type InboxEntry, useInboxText } from "./InboxItem.tsx";

/** The most of a group shown, and answered, at once: what the server takes (`MAX_TOGETHER`). */
const SHOWN = 10;

/**
 * What an Approval may be answered together with: its agent's others for the same action of the same installed tool.
 * Null for anything else, which is only ever answered alone: a proposal, a checkpoint, an agent's request in its words,
 * a CLI's own tool (no `toolId`), a publish_branch call whose push is gone, one of a trial (its card's buttons say that a yes is for real), or one whose agent the
 * reader can't open.
 */
function groupKey(item: InboxEntry): string | null {
  if (item.kind !== "approval" || item.status !== "pending" || item.proposalId || item.rootId || item.trial) return null;
  // A push no longer staged offers only Deny (`PublishCard`): never allowed with others.
  if (item.publish && "gone" in item.publish) return null;
  return item.agent?.id && item.about?.toolId ? JSON.stringify([item.agent.id, item.about.toolId, item.about.action]) : null;
}

/** What waits, newest first, each with the others it may be answered together with (`groupKey`), where the newest of them is. */
export function together(waiting: InboxEntry[]): { id: string; items: InboxEntry[]; alone: boolean }[] {
  const groups = new Map<string, InboxEntry[]>();
  for (const q of waiting) {
    const id = groupKey(q) ?? q.id;
    groups.set(id, [...(groups.get(id) ?? []), q]);
  }
  return [...groups].map(([id, items]) => ({ id, items, alone: groupKey(items[0]!) === null }));
}

type Result = Awaited<ReturnType<typeof api.questions.answerTogether>>[number]["result"];
/** What one go at a group did: how many it answered, and each item it didn't, with why. */
export type Answered = { decision: "allow" | "deny"; answered: number; refused: { item: InboxEntry; why: Exclude<Result, "answered"> }[] };

/**
 * Which cards of `list` were seen, by id: every `data-edge` in them was on screen. Their top, their end and the end of
 * their tool's input, which the browser counts only once it shows inside the box that scrolls it: a card longer than the
 * screen, or an input longer than its box, counts once it was scrolled through.
 */
function useSeen(ids: string[]) {
  const list = useRef<HTMLUListElement>(null);
  const [seen, setSeen] = useState<string[]>([]);
  const shown = useRef(new WeakSet<Element>());
  const cards = ids.join(" ");
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) shown.current.add(e.target);
      const through = [...list.current!.children].filter((li) => [...li.querySelectorAll("[data-edge]")].every((edge) => shown.current.has(edge)));
      setSeen((prev) => [...new Set([...prev, ...through.map((li) => li.id)])]);
    });
    for (const edge of list.current!.querySelectorAll("[data-edge]")) observer.observe(edge);
    return () => observer.disconnect();
  }, [cards]);
  return { list, seen: (id: string) => seen.includes(`item-${id}`) };
}

/**
 * The waiting Approvals of one agent for one action, newest first, each its full card (`show`): from two, under a heading
 * that allows or declines the ones shown in one go, once each was seen, but those the person started to answer: an answer
 * to the group would lose what they typed. One alone renders here too, with no heading,
 * so its card keeps what was typed in it when another joins.
 */
export function ApprovalGroup({
  items,
  target,
  show,
  onAnswered,
}: {
  items: InboxEntry[];
  /** The item the page was opened on: among those shown, wherever it stands. */ target?: string;
  show: (item: InboxEntry, onStarted: (started: boolean) => void) => ReactNode;
  onAnswered: (answered: Answered) => void;
}) {
  const { t } = useTranslation("questions");
  const id = useId();
  const queryClient = useQueryClient();
  // The cards an answer was started on, by id: false once what was typed is cleared and Remember put back.
  const [started, setStarted] = useState<Record<string, boolean>>({});
  const onStarted = (of: string) => (now: boolean) => setStarted((prev) => ((prev[of] ?? false) === now ? prev : { ...prev, [of]: now }));
  // Newer ones never push out a card an answer was started on, even cleared since, nor the target.
  const rank = (i: InboxEntry) => (started[i.id] ? 0 : i.id === target ? 1 : i.id in started ? 2 : 3);
  const kept = items.toSorted((a, b) => rank(a) - rank(b)).slice(0, SHOWN);
  const shown = items.filter((i) => kept.includes(i));
  const joined = shown.filter((i) => !started[i.id]);
  const left = shown.length - joined.length;
  const { list, seen } = useSeen(shown.map((i) => i.id));
  const answer = useMutation(
    orpc.questions.answerTogether.mutationOptions({
      // The items as they were answered: the list may be read again, without them, before the answer comes back. Told from
      // here, not from `mutate`, whose callbacks are dropped once the group is gone.
      onMutate: () => joined,
      onSuccess: (results, { decision }, sent) =>
        onAnswered({
          decision,
          answered: results.filter((r) => r.result === "answered").length,
          refused: results.flatMap(({ questionId, result }) => {
            const item = sent.find((i) => i.id === questionId);
            return item && result !== "answered" ? [{ item, why: result }] : [];
          }),
        }),
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.questions.key() }),
    }),
  );
  const ready = joined.every((i) => seen(i.id));
  const count = joined.length;
  const send = (decision: "allow" | "deny") => answer.mutate({ questionIds: joined.map((i) => i.id), decision });
  const { agent, about } = visibleDeep({ agent: items[0]!.agent, about: items[0]!.about });
  const grouped = items.length > 1;
  return (
    <div role={grouped ? "group" : undefined} aria-labelledby={grouped ? id : undefined}>
      {grouped && (
        // On a phone (held upright: it would fill one on its side), it stays under the app's bar while its cards scroll, opaque over them.
        <div className="mb-4 flex flex-col gap-3 rounded-3xl bg-paper p-4 shadow-card max-md:bg-surface max-md:[@media(min-height:36rem)]:sticky max-md:top-[calc(3rem+var(--top-gap))] max-md:z-10 sm:px-6">
          <div>
            <h3 id={id} className="text-[15px] font-medium wrap-anywhere">
              {t("group.title", { count: items.length, tool: about!.tool, action: about!.action, agent: agent!.name })}
            </h3>
            {items.length > shown.length && <p className="text-[13px] text-muted">{t("group.showing", { shown: shown.length, count: items.length })}</p>}
            {/* Always there, so its words are announced as they come. */}
            <p role="status" className="text-[13px] text-muted">
              {left > 0 && t("group.left", { count: left })}
            </p>
          </div>
          {count > 0 && (
            <div className="flex flex-wrap gap-2 max-md:flex-col">
              <Button disabled={!ready || answer.isPending} aria-describedby={`${id}-first`} onClick={() => send("allow")}>
                {t("group.allow", { count })}
              </Button>
              <Button variant="secondary" disabled={!ready || answer.isPending} aria-describedby={`${id}-first`} onClick={() => send("deny")}>
                {t("group.decline", { count })}
              </Button>
            </div>
          )}
          {!ready && (
            <p id={`${id}-first`} className="text-[13px] text-muted">
              {t("group.lookFirst", { count })}
            </p>
          )}
          {answer.error && (
            <p role="alert" className="text-[13px] text-danger">
              {answer.error.message}
            </p>
          )}
        </div>
      )}
      {/* On a phone, a control focused from below stops under the heading, not behind it. */}
      <ul ref={list} className={`flex flex-col gap-4 ${grouped ? "max-md:[&_:is(a,button,input,textarea)]:scroll-mt-84" : ""}`}>
        {shown.map((item) => (
          // Locked while the group's answer to it is sent: a reply typed meanwhile would be lost.
          <li
            key={item.id}
            id={`item-${item.id}`}
            inert={answer.isPending && answer.variables.questionIds.includes(item.id)}
            className="relative inert:opacity-60"
          >
            <span aria-hidden data-edge className="absolute top-0 size-px" />
            {show(item, onStarted(item.id))}
            <span aria-hidden data-edge className="absolute bottom-0 size-px" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What answering a group did, focused as it shows since the buttons pressed are gone: how many, then each one that wasn't answered and why. */
export function GroupSummary({ answered: { decision, answered, refused } }: { answered: Answered }) {
  const { t } = useTranslation("questions");
  const { askedText } = useInboxText();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const whys = [...new Set(refused.map((r) => r.why))];
  const line = [
    t(`group.done.${decision}`, { count: answered }),
    ...whys.map((why) => t(`group.refused.${why}`, { count: refused.filter((r) => r.why === why).length })),
  ].join(" ");
  return (
    <div ref={box} tabIndex={-1} className="mb-4 rounded-3xl bg-paper p-4 text-[14px] shadow-card sm:px-6">
      <p className="font-medium">{line}</p>
      {refused.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] text-muted">
          {refused.map(({ item, why }) => (
            <li key={item.id}>
              <span className="line-clamp-3 wrap-anywhere">
                {t(`group.why.${why}`, { what: askedText(visibleDeep(item.payload), visibleDeep(item.about)) })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
