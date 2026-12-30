import { qualifiedName } from "@dispand/domain/plugins/names";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, LockKeyhole, Users, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { sharedLink } from "../../lib/conversation-link.ts";
import { useFormat } from "../../lib/format.ts";
import { refusal } from "../../lib/refusal.ts";
import { useRun } from "../../lib/run-watch.ts";
import { useSharing } from "../../lib/sharing.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";

/** Its two states carry a word each, never the icon alone. */
const State = ({ shared, children }: { shared: boolean; children: ReactNode }) => {
  const Icon = shared ? Users : LockKeyhole;
  return (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{children}</span>
    </>
  );
};
const line = "flex min-w-0 items-center gap-1.5 text-[13px] text-muted";

/** A conversation nothing was said in yet: there is nothing to share. */
export function PrivateLine() {
  const { t } = useTranslation("assistant");
  return (
    <p className={line}>
      <State shared={false}>{t("privateChat")}</State>
    </p>
  );
}

/**
 * Who can read a conversation, by its title: plain text, or for its person the one control to share it or to stop.
 * `runId` may be a Job it consulted, which says the same and changes nothing. `agent`: the one it is with, by name.
 * `beside`: it shares its title's row, so on a phone it says only "Shared".
 */
export function WhoReads({ runId, agent, beside }: { runId: string; agent: string; beside?: boolean }) {
  const { t } = useTranslation("assistant");
  const sharing = useSharing(runId);
  const run = useRun(runId);
  const { conversation, lost } = sharing;
  // Nothing is said before it is known: never "Private" of a conversation that others read.
  if (!conversation && !lost) return sharing.known ? null : <p className={`${line} min-h-11 sm:min-h-8`} />;
  // Once emptied, there is nothing left to share, but one shared before can still be stopped.
  // A private trigger's Job can't be shared: the server refuses, so no control is offered, but to say why a share just
  // asked was refused, or to wait for its answer.
  const offered = conversation?.canShare !== false || sharing.pending || sharing.failed;
  if (lost || (conversation?.mine && offered && conversation.id === runId && (conversation.shared || !run?.run.contentRemovedAt)))
    return <ShareDialog runId={runId} agent={agent} sharing={sharing} beside={beside} />;
  if (!conversation?.shared) return <PrivateLine />;
  const text = conversation.mine ? t("sharedChat") : conversation.person ? t("sharedBy", { name: conversation.person }) : t("sharedByFormer");
  return (
    <p className={line} title={text}>
      <State shared>{text}</State>
    </p>
  );
}

/** The same for a chat on a dashboard, under its title: its agent is told by id. */
export function WidgetReaders({ runId, agentId }: { runId: string; agentId: string | undefined }) {
  const { t } = useTranslation("shell");
  const agents = useQuery(orpc.agents.list.queryOptions());
  const agent = agents.data?.find((a) => a.id === agentId);
  return (
    <div className="flex shrink-0 px-5">
      <WhoReads key={runId} runId={runId} agent={agent ? qualifiedName(agent.plugin?.name ?? null, agent.name) : t("history.unknownAgent")} />
    </div>
  );
}

function ShareDialog({ runId, agent, sharing, beside }: { runId: string; agent: string; sharing: ReturnType<typeof useSharing>; beside?: boolean }) {
  const { t } = useTranslation("assistant");
  const title = useRef<HTMLHeadingElement>(null);
  const conversation = sharing.lost ? null : sharing.conversation;
  const shared = !!conversation?.shared;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          className={`${beside ? "" : "-ml-2"} min-w-0 max-w-full justify-start gap-1.5 self-start px-2 py-0 text-[13px] font-normal text-muted sm:min-h-8`}
          aria-label={conversation ? t(shared ? "sharedChatAction" : "privateChatAction") : undefined}
        >
          {conversation ? (
            <State shared={shared}>
              {shared && beside ? (
                <>
                  <span className="md:hidden">{t("sharedShort")}</span>
                  <span className="max-md:hidden">{t("sharedChat")}</span>
                </>
              ) : (
                t(shared ? "sharedChat" : "privateChat")
              )}
            </State>
          ) : (
            <span className="truncate">{t("share.stateUnknown")}</span>
          )}
          <ChevronDown className="size-3 shrink-0" aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        // Its title, not a button: the first Enter can't share.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          title.current?.focus();
        }}
      >
        <Sharing runId={runId} agent={agent} sharing={sharing} title={title} />
      </DialogContent>
    </Dialog>
  );
}

/** Full width on a phone, stacked, the main one first. */
const buttons = "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end";
const text = "text-[14px] text-muted";

function Sharing({
  runId,
  agent,
  sharing: { conversation, shown, pending, lost, failed, error: said, change },
  title,
}: {
  runId: string;
  agent: string;
  sharing: ReturnType<typeof useSharing>;
  title: React.RefObject<HTMLHeadingElement | null>;
}) {
  const { t } = useTranslation(["assistant", "common"]);
  const workspace = useWorkspaces().workspaces.find((w) => w.workspaceId === conversation?.workspaceId)?.name ?? "";
  const link = sharedLink(runId, conversation?.workspaceId);
  const [copied, setCopied] = useState<"copied" | "manual" | null>(null);
  // What this chat read of its person's others and the machines that keep a copy, as of now: nobody shares before they have seen it.
  const read = useQuery({ ...orpc.runs.get.queryOptions({ input: { runId } }), gcTime: 0 });
  const reads = read.data?.privateReads;
  const was = useRef(shown);
  useEffect(() => {
    if (was.current === shown) return;
    was.current = shown;
    setCopied(null);
    title.current?.focus();
  }, [shown, title]);
  const error =
    lost && !pending
      ? t("share.stateUnknown")
      : failed
        ? refusal(said, t(shown ? "share.stopFailed" : "share.shareFailed"))
        : !shown && read.isError && !read.data
          ? t("share.shareFailed")
          : null;

  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <DialogTitle ref={title} tabIndex={-1} className="min-w-0 wrap-anywhere outline-none">
          {shown ? t("share.sharedTitle", { workspace }) : t("share.privateTitle")}
        </DialogTitle>
        <DialogClose
          aria-label={t("common:actions.close")}
          className="-mr-3 -mt-2.5 grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
        >
          <X size={16} aria-hidden />
        </DialogClose>
      </div>
      {shown ? (
        <>
          <DialogDescription>{t("share.sharedNow")}</DialogDescription>
          <p className={text}>{t("share.stopLimits")}</p>
        </>
      ) : (
        <>
          <DialogDescription>{t("share.managers")}</DialogDescription>
          <p className={`${text} empty:hidden`}>{read.data?.runners && <RunnerLines {...read.data.runners} />}</p>
          <div className={text}>
            <p id="share-shows" className="wrap-anywhere">
              {t("share.shows", { workspace })}
            </p>
            <ul aria-labelledby="share-shows" className="mt-1.5 list-disc space-y-1 pl-5 wrap-anywhere">
              <li>{t("share.showsAll")}</li>
              <li>{t("share.showsFiles")}</li>
              <li>{t("share.showsProposals")}</li>
              <li>{t("share.showsConsults")}</li>
              {!!reads?.conversations && <li>{t("share.quoted.conversations", { count: reads.conversations, agent })}</li>}
              {reads?.before && <li>{t("share.quoted.conversationsBefore")}</li>}
              {reads?.memory && <li>{t("share.quoted.memory", { agent })}</li>}
              {reads?.triggers && <li>{t("share.quoted.triggers")}</li>}
              {reads?.agents && <li>{t("share.quoted.agents")}</li>}
            </ul>
          </div>
          {reads?.accounts.map((tool) => (
            <p key={tool} className="text-[14px] font-medium wrap-anywhere">
              {t("share.usedAccount", { tool })}
            </p>
          ))}
          <p className={text}>{t("share.limits")}</p>
          <p className={text}>{t("share.sharedReach")}</p>
        </>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {shown && copied === "manual" && (
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the copy they asked for is theirs to make: the link takes the focus, selected
        <Input autoFocus aria-label={t("share.linkField")} readOnly value={link} onFocus={(e) => e.target.select()} />
      )}
      <p role="status" className="text-[13px] text-muted empty:hidden">
        {copied === "copied" && t("share.linkCopied")}
      </p>
      <div className={buttons}>
        {shown ? (
          <>
            <Button variant="outline" disabled={pending} onClick={change}>
              {pending ? t("share.stopping") : t("share.stop")}
            </Button>
            <Button
              disabled={lost || pending}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link);
                  setCopied("copied");
                } catch {
                  setCopied("manual");
                }
              }}
            >
              {t("share.copyLink")}
            </Button>
          </>
        ) : (
          <>
            <DialogClose asChild>
              <Button variant="outline">{t("share.keep")}</Button>
            </DialogClose>
            <Button
              disabled={pending || (conversation?.canShare === false && !lost) || (!read.data && read.isFetching)}
              onClick={() => (read.data ? change() : void read.refetch())}
            >
              {pending ? t("share.sharing") : t("share.share")}
            </Button>
          </>
        )}
      </div>
    </>
  );
}

type Machine = { id: string; name: string; bare: boolean };

/**
 * The machines that keep a copy of the conversation (`ranOn`), and who can have it read where every conversation shares the disk.
 * `next`, the one it goes on with, is named apart when that is another.
 */
function RunnerLines({ ranOn, next }: { ranOn: Machine[]; next: Machine | null }) {
  const { t } = useTranslation("assistant");
  const format = useFormat();
  const former = ranOn.filter((r) => r.id !== next?.id);
  return [
    former.length > 0 && t("runnerKept", { count: former.length, runners: format.list(former.map((r) => r.name)) }),
    next && t(former.length < ranOn.length ? "runnerCopy" : "runnerNext", { runner: next.name }),
    ...[...former, ...(next ? [next] : [])].map((r) => r.bare && t("runnerShared", { runner: r.name })),
  ]
    .filter(Boolean)
    .join(" ");
}

/** Last in an empty conversation: who will read it, and which machine keeps it. `harnessId`: the one picked for it. */
export function WhoWillRead({ harnessId }: { harnessId: string | undefined }) {
  const { t } = useTranslation("assistant");
  const harnesses = useQuery({ ...orpc.harnesses.list.queryOptions(), enabled: !!harnessId });
  const harness = harnesses.data?.find((h) => h.id === harnessId);
  const runnerId = harness?.type === "cli" ? harness.runnerId : undefined;
  const runners = useQuery({ ...orpc.runners.list.queryOptions(), enabled: !!runnerId });
  const runner = runners.data?.find((r) => r.id === runnerId);
  const machine = runner && { id: runner.id, name: runner.name, bare: runner.kind === "bare" };
  return (
    <p className="max-w-md text-[13px]">
      <LockKeyhole size={14} className="mr-1.5 inline align-[-2px]" aria-hidden />
      {t("whoReads")} {machine && <RunnerLines ranOn={[machine]} next={machine} />}
    </p>
  );
}
