import { visibleDeep } from "@dispand/domain/visible-text";
import { type NextStep, nextStep } from "@dispand/domain/platform/setup-next";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { type api, orpc } from "../../lib/api.ts";
import { useNextStep } from "../chat/SetupNext.tsx";
import { StepList, useManages } from "../chat/SetupPart.tsx";

export type SetupEntry = Awaited<ReturnType<typeof api.questions.setups>>[number];
type Props = {
  entry: SetupEntry;
  /** Something changed that only a new read tells (a draft set up, a runner connected). */
  onChanged: () => void;
  /** The entry goes while the keyboard is in it: what to say, as the Inbox moves on. */
  onGone: (said: string) => void;
};

/**
 * A conversation's setup that waits for its person, in their Inbox: the next step and its action, as the bar above its
 * message box shows them, its whole list, and "Not now". It goes by itself once no required step is theirs to do.
 */
export function SetupItem({ entry: askedEntry, ...rest }: Props) {
  // Shown with its hidden characters written out (`visibleText`).
  const props = { ...rest, entry: visibleDeep(askedEntry) };
  const next = nextStep(props.entry.setup, useManages());
  return next && <Item {...props} next={next} />;
}

function Item({ entry: { runId, agent, setup }, next, onChanged, onGone }: Props & { next: NextStep }) {
  const { t } = useTranslation("questions");
  const { t: tc } = useTranslation("chat");
  const { root, open, setOpen, titleId, words, count, error, button } = useNextStep(setup, runId, next);
  const postpone = useMutation(orpc.tools.postponeSetup.mutationOptions());
  const title = setup.title ?? tc("setup.untitled");
  const gone = useRef(() => {});
  useEffect(() => {
    gone.current = () => onGone(t(postpone.isIdle ? "setup.finished" : "setup.postponed"));
  });
  useLayoutEffect(() => {
    const item = root.current;
    return () => {
      if (item?.contains(document.activeElement)) gone.current();
    };
  }, [root]);
  return (
    <article ref={root} aria-label={t("setup.entry", { title })} className="rounded-3xl bg-paper p-4 sm:p-6 text-[14px] shadow-card">
      <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
        <span className="rounded-full bg-hover px-2 py-0.5 text-[12px] font-medium text-fg">{t("setup.tag")}</span>
        <span>{agent.name}</span>
        <span aria-hidden>·</span>
        <span>{count}</span>
        <span aria-hidden>·</span>
        <Link to="/assistant" search={{ run: runId }} className="text-accent hover:underline">
          {t("setup.open")}
        </Link>
      </p>
      <h3 tabIndex={-1} className="break-words text-[15px] font-medium">
        {title}
      </h3>
      <p id={titleId} className="mt-1 break-words">
        {words}
      </p>
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {button}
          <Collapsible.Trigger asChild>
            <Button type="button" variant="ghost" className="group">
              {t(open ? "setup.hide" : "setup.showAll")}
              <ChevronDown size={16} aria-hidden className="motion-safe:transition-transform group-data-[state=open]:rotate-180" />
            </Button>
          </Collapsible.Trigger>
        </div>
        {error && (
          <p role="alert" className="mt-2 text-[13px] text-danger">
            {error}
          </p>
        )}
        <Collapsible.Content className="mt-3 text-[13px]">
          <StepList where="bar" data={setup} runId={runId} mine onDone={onChanged} />
        </Collapsible.Content>
      </Collapsible.Root>
      <div className="-mb-2 mt-3 flex flex-wrap items-center gap-x-2 pt-2">
        {/* Not disabled while it is said: that would drop the keyboard's focus. */}
        <Button type="button" variant="ghost" className="-ml-3" onClick={() => postpone.isPending || postpone.mutate({ runId })}>
          {t("setup.notNow")}
        </Button>
        <span className="text-[13px] text-muted">{t("setup.notNowHint")}</span>
      </div>
      {postpone.isError && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {t("setup.notNowFailed")}
        </p>
      )}
    </article>
  );
}
