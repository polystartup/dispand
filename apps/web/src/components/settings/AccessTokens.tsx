import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SaveButton } from "@/components/ui/save";
import { api, orpc } from "../../lib/api.ts";
import { useCan } from "../../lib/can.ts";
import { useFormat } from "../../lib/format.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { selectClass } from "../data/NewFieldPopover.tsx";
import { Empty, FormField, List, Section } from "./parts.tsx";

const GROUPS = ["jobs", "rows", "audit", "usage"] as const;
type Group = (typeof GROUPS)[number];
const DAYS = [30, 90, 365] as const;
const API_PAGE = "https://github.com/polystartup/dispand/blob/main/docs/user/reference/api.md";

type Token = { id: string; name: string; groups: Group[]; prefix: string; endsAt: Date; lastUsedAt: Date | null; person?: string };

/** Settings › Connected apps, second section: the personal access tokens of the current workspace, and the dialog that makes one. */
export function AccessTokens() {
  const { t } = useTranslation("settings");
  const { current } = useWorkspaces();
  const tokens = useQuery(orpc.accessTokens.list.queryOptions());
  const reads = current?.role !== "reader";
  return (
    <Section id="access-tokens" title={t("accessTokens.title")}>
      {tokens.error && !tokens.data ? (
        <p role="alert" className="text-[14px] text-danger">
          {t("accessTokens.loadFailed")}
        </p>
      ) : !tokens.data ? (
        <p role="status">{t("loading")}</p>
      ) : (
        <>
          {tokens.error && (
            <p role="alert" className="text-[14px] text-danger">
              {t("accessTokens.stale")}
            </p>
          )}
          {/* One place for every state: a made token lives in this component's state, and a list read again must not unmount it. */}
          {reads && <NewToken />}
          {tokens.data.mine.length === 0 ? (
            <Empty title={t("accessTokens.emptyTitle")} text={t(reads ? "accessTokens.emptyText" : "accessTokens.emptyReader")}>
              {null}
            </Empty>
          ) : (
            <List>
              {tokens.data.mine.map((token) => (
                <Row key={token.id} token={token} />
              ))}
            </List>
          )}
          {tokens.data.others && tokens.data.others.length > 0 && (
            <List>
              {tokens.data.others.map((token) => (
                <Row key={token.id} token={token} />
              ))}
            </List>
          )}
        </>
      )}
    </Section>
  );
}

function Row({ token }: Readonly<{ token: Token }>) {
  const { t } = useTranslation("settings");
  const { date, relative } = useFormat();
  const [now] = useState(Date.now);
  const ended = token.endsAt.getTime() <= now;
  const since = token.lastUsedAt ? Math.max(0, now - token.lastUsedAt.getTime()) : 0;
  const when = !token.lastUsedAt
    ? ""
    : since < 3600_000
      ? relative(-Math.round(since / 60_000), "minute")
      : since < 86400_000
        ? relative(-Math.round(since / 3600_000), "hour")
        : relative(-Math.round(since / 86400_000), "day");
  const dates = [
    ended ? t("accessTokens.ended") : t("accessTokens.endsOn", { date: date(token.endsAt) }),
    token.lastUsedAt ? t("accessTokens.lastUsed", { when }) : t("accessTokens.neverUsed"),
  ].join(", ");
  return (
    // Stacked at 320 px: name, what it reads, dates, action.
    <li className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1 space-y-0.5 break-words text-[14px]">
        <p className="text-[15px]">
          <span className="font-medium">{token.person ? t("accessTokens.row", { person: token.person, name: token.name }) : token.name}</span>{" "}
          <span className="font-mono text-[13px] text-muted">{`${token.prefix}…`}</span>
        </p>
        <p className="text-muted">{token.groups.map((g) => t(`accessTokens.group.${g}`)).join(", ")}</p>
        <p className="text-muted">{dates}</p>
      </div>
      <Revoke token={token} />
    </li>
  );
}

function Revoke({ token }: Readonly<{ token: Token }>) {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const label = { name: token.name, prefix: token.prefix, person: token.person };
  const end = useMutation(
    orpc.accessTokens.revoke.mutationOptions({
      onSuccess: async () => {
        setOpen(false);
        await queryClient.invalidateQueries({ queryKey: orpc.accessTokens.list.key() });
      },
      // Already revoked from another window: the list says so, and the dialog has nothing left to ask.
      onError: (error) => {
        if (error instanceof ORPCError && error.code === "NOT_FOUND") setOpen(false);
      },
    }),
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (end.isPending) return;
        setOpen(next);
        end.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button
          ref={button}
          size="sm"
          variant="outline"
          className="self-start"
          aria-label={t(token.person ? "accessTokens.revokeNamedBy" : "accessTokens.revokeNamed", label)}
        >
          {t("accessTokens.revoke")}
        </Button>
      </DialogTrigger>
      <DialogContent
        onCloseAutoFocus={(e) => {
          // A row revoked is gone, and its button with it.
          if (button.current?.isConnected) return;
          e.preventDefault();
          document.getElementById("access-tokens")?.focus();
        }}
      >
        <DialogTitle>{t(token.person ? "accessTokens.confirmBy" : "accessTokens.confirm", label)}</DialogTitle>
        <DialogDescription>{t("accessTokens.effect")}</DialogDescription>
        <form
          className="flex justify-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!end.isPending) end.mutate({ tokenId: token.id });
          }}
        >
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={end.isPending}>
              {t("common:actions.cancel")}
            </Button>
          </DialogClose>
          <SaveButton mutation={end} variant="destructive">
            {t("accessTokens.revokeToken")}
          </SaveButton>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The button and its dialog. The made token lives only in this component's state: closing the dialog in any way drops it. */
function NewToken() {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const { current } = useWorkspaces();
  // A group that takes a permission is chosen only by who holds it (`GROUP_PERMISSION`).
  const held: Record<Group, boolean> = { jobs: true, rows: true, audit: useCan("audit"), usage: useCan("budgets") };
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState<(typeof DAYS)[number]>(90);
  const [groups, setGroups] = useState<Group[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [copy, setCopy] = useState<"copied" | "manual" | null>(null);
  const field = useRef<HTMLInputElement>(null);
  // Not the query's mutation cache: it would keep the token after the dialog is gone.
  const make = useMutation({
    mutationFn: async () => {
      const made = await api.accessTokens.create({ name, days, groups });
      setToken(made.token);
    },
  });
  const close = () => {
    setOpen(false);
    setName("");
    setDays(90);
    setGroups([]);
    setToken(null);
    setCopy(null);
    make.reset();
    void queryClient.invalidateQueries({ queryKey: orpc.accessTokens.list.key() });
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (make.isPending) return;
        if (next) setOpen(true);
        else close();
      }}
    >
      <DialogTrigger asChild>
        <Button>{t("accessTokens.new")}</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{t("accessTokens.dialogTitle")}</DialogTitle>
        {token ? (
          <>
            <DialogDescription>{t("accessTokens.copyNow")}</DialogDescription>
            <FormField htmlFor="access-token-value" label={t("accessTokens.token")}>
              <Input id="access-token-value" ref={field} readOnly value={token} className="font-mono" onFocus={(e) => e.target.select()} />
            </FormField>
            <p role="status" className="text-sm text-muted">
              {copy === "copied" ? t("accessTokens.copied") : copy === "manual" ? t("accessTokens.copyManual") : ""}
            </p>
            <p className="text-[13px] text-muted">
              {t("accessTokens.useBefore")}
              <a href={API_PAGE} target="_blank" rel="noreferrer" className="underline">
                {t("accessTokens.apiReference")}
              </a>
              {t("accessTokens.useAfter")}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(token);
                    setCopy("copied");
                    setTimeout(() => setCopy((c) => (c === "copied" ? null : c)), 2000);
                  } catch {
                    field.current?.focus();
                    field.current?.select();
                    setCopy("manual");
                  }
                }}
              >
                {copy === "copied" ? t("accessTokens.copiedButton") : t("accessTokens.copy")}
              </Button>
              <Button onClick={close}>{t("accessTokens.done")}</Button>
            </div>
          </>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!make.isPending) make.mutate();
            }}
          >
            <FormField htmlFor="access-token-name" label={t("accessTokens.name")} hint={t("accessTokens.nameHint")}>
              <Input
                id="access-token-name"
                required
                maxLength={100}
                autoComplete="off"
                value={name}
                disabled={make.isPending}
                onChange={(e) => setName(e.target.value)}
              />
            </FormField>
            <FormField htmlFor="access-token-workspace" label={t("accessTokens.workspace")}>
              <Input id="access-token-workspace" readOnly value={current?.name ?? ""} />
            </FormField>
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-[13px] font-medium text-muted">{t("accessTokens.reads")}</legend>
              {GROUPS.filter((g) => held[g]).map((g) => (
                <label key={g} className="flex items-center gap-2 text-[14px]">
                  <input
                    type="checkbox"
                    name={g}
                    className="size-4 accent-[var(--color-accent)]"
                    checked={groups.includes(g)}
                    disabled={make.isPending}
                    onChange={(e) => setGroups(e.target.checked ? [...groups, g] : groups.filter((x) => x !== g))}
                  />
                  {t(`accessTokens.group.${g}`)}
                </label>
              ))}
              <p className="text-[12px] text-faint">{t("accessTokens.readsHint")}</p>
            </fieldset>
            <FormField htmlFor="access-token-days" label={t("accessTokens.ends")}>
              <select
                id="access-token-days"
                className={selectClass}
                value={days}
                disabled={make.isPending}
                onChange={(e) => setDays(Number(e.target.value) as typeof days)}
              >
                {DAYS.map((d) => (
                  <option key={d} value={d}>
                    {t(`accessTokens.days.${d}`)}
                  </option>
                ))}
              </select>
            </FormField>
            <div className="flex justify-end">
              <SaveButton mutation={make} errorText={t("accessTokens.makeFailed")} disabled={!name.trim() || groups.length === 0}>
                {t("accessTokens.make")}
              </SaveButton>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
