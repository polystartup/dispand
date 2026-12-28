import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { type api, orpc } from "../../lib/api.ts";
import { useFormat } from "../../lib/format.ts";
import { useText } from "../../lib/message.ts";
import { CopyValue, type Done, LongList, RunnerToRun, useSignIns } from "./LoadParts.tsx";

type Person = Done["people"]["listed"][number];

/** Someone to bring in, by the link this install e-mailed them, or their owner sends them. */
function Invitation({ person, link, emailed }: { person: string; link: string; emailed: boolean }) {
  const { t } = useTranslation("settings");
  return (
    <>
      {t(emailed ? "transfer.done.invitation.emailed" : "transfer.done.invitation.notEmailed", { person })}
      <CopyValue hidden value={link} label={t("transfer.done.invitation.copy")} named={t("transfer.done.invitation.copyNamed", { person })} />
    </>
  );
}

type Runner = Done["runners"]["listed"][number];
const connected = (here: Awaited<ReturnType<typeof api.runners.list>> | undefined, { id }: Runner) => !!here?.some((r) => r.id === id && r.status === "online");

/** The copy is loaded: what is left for its owner to do. `invites`: nobody comes with an account, so what is theirs waits. */
export function LoadDone({ done, workspace, invites }: { done: Done; workspace: string; invites: boolean }) {
  const { t } = useTranslation("settings");
  const text = useText();
  const format = useFormat();
  const signIns = useSignIns()(done.signInAgain);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const named = ({ name, email }: Person) => (name === email ? name : `${name} (${email})`);
  const { people, runners, repairs, tokens } = done;
  const invited = people.listed.flatMap((p) => (p.is === "invited" ? [p] : []));
  const waiting = people.listed.flatMap((p) => {
    const count = "held" in p ? p.held.conversations + p.held.memories + p.held.pages : 0;
    return count > 0 ? [{ person: named(p), count }] : [];
  });
  const toRun = runners.listed.filter((r) => !r.reconnects);
  // Asked until each is here: its row, and what the page says first, follow it.
  const here = useQuery(
    orpc.runners.list.queryOptions({
      enabled: toRun.length > 0,
      refetchInterval: ({ state: { data } }) => (toRun.every((r) => connected(data, r)) ? false : 2000),
    }),
  ).data;
  const away = toRun.filter((r) => !connected(here, r));
  const left = done.stopOldSide || invited.length + waiting.length + tokens.listed.length + signIns.listed.length + away.length + done.turnNotificationsOn > 0;
  // Those their command brings back, with their agents.
  const back = away.flatMap((r) => (r.command === null || r.again ? [] : [r.name]));
  return (
    <section aria-labelledby="load-done" className="space-y-6">
      <div className="space-y-1">
        <h2 id="load-done" ref={title} tabIndex={-1} className="text-[22px] font-semibold tracking-tight outline-none wrap-anywhere">
          {t("transfer.done.title", { workspace })}
        </h2>
        <p role="status" className="text-[15px] wrap-anywhere">
          {back.length > 0
            ? t("transfer.done.waits", { count: back.length, runners: format.list(back) })
            : t(left ? "transfer.done.left" : "transfer.done.lead")}
        </p>
      </div>
      {(left || toRun.length > 0) && (
        <section aria-labelledby="load-left" className="space-y-4">
          <h3 id="load-left" className="text-[15px] font-semibold">
            {t(left ? "transfer.done.todo" : "transfer.done.nothing")}
          </h3>
          {done.stopOldSide && <p className="rounded-2xl bg-stripe p-4 text-[14px] font-medium">{t("transfer.done.stopOld")}</p>}
          {invited.length > 0 && (
            <div className="space-y-2">
              <LongList of={{ listed: invited, more: people.more }} item={(p) => <Invitation person={named(p)} link={p.link} emailed={p.emailed} />} />
              <p className="text-[13px] text-muted">{t("transfer.done.links")}</p>
              {invites && <p className="text-[14px]">{t("transfer.done.off")}</p>}
            </div>
          )}
          {waiting.length > 0 && <LongList of={{ listed: waiting, more: 0 }} item={(held) => t("transfer.done.held", held)} />}
          {tokens.listed.length > 0 && <LongList of={tokens} item={(token) => t("transfer.done.token", token)} />}
          {signIns.listed.length > 0 && <LongList of={signIns} item={(line) => line} />}
          {toRun.length > 0 && <LongList of={{ listed: toRun, more: runners.more }} item={(r) => <RunnerToRun runner={r} connected={connected(here, r)} />} />}
          {done.turnNotificationsOn > 0 && <p className="text-[14px]">{t("transfer.done.notifications", { count: done.turnNotificationsOn })}</p>}
        </section>
      )}
      {repairs.listed.length > 0 && (
        <section aria-labelledby="load-repairs" className="space-y-2">
          <h3 id="load-repairs" className="text-[15px] font-semibold">
            {t("transfer.done.repairs")}
          </h3>
          <LongList of={repairs} labelledBy="load-repairs" item={text} />
        </section>
      )}
      <p className="text-[14px]">{t("transfer.done.everyone")}</p>
    </section>
  );
}
