import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";

/** The most people the picker lists at once: the rest are found by typing. */
export const MOST_LISTED = 50;

const codeOf = (error: unknown) => (error as { code?: string }).code;
/** The item was answered, or moved, meanwhile. */
const isGone = (error: unknown) => codeOf(error) === "CONFLICT" || codeOf(error) === "NOT_FOUND";
/** A refusal the server worded itself (`message()`), as opposed to a request that never got there. */
const refusal = (error: unknown) => (codeOf(error) === "BAD_REQUEST" || codeOf(error) === "FORBIDDEN" ? (error as Error).message : null);

/**
 * "More for this item": a native button with its text, opening a menu of what a person may do with an item that waits.
 * `pass`: it waits on the reader, who may pass it on. `takeOver`: it waits on `takeOver.name` and the reader, a manager, may
 * take it over now (the server says so, `waitOf`). `onPassed` says to whom (the item leaves); `onGone`: it was answered or moved meanwhile.
 */
export function MoveMenu({
  questionId,
  kind,
  pass,
  takeOver,
  onPassed,
  onTakenOver,
  onGone,
}: {
  questionId: string;
  kind: "approval" | "question";
  pass?: boolean;
  takeOver?: { name: string };
  onPassed?: (name: string) => void;
  onTakenOver?: () => void;
  onGone?: () => void;
}) {
  const { t } = useTranslation("questions");
  const [dialog, setDialog] = useState<"pass" | "takeOver" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!pass && !takeOver) return null;
  // Back on the button the dialog came from, unless the page moved focus as the item left.
  const back = (event: Event) => {
    event.preventDefault();
    if (document.activeElement === document.body) trigger.current?.focus();
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            ref={trigger}
            type="button"
            className="inline-flex min-h-11 items-center self-start rounded-xl bg-secondary px-3 text-sm font-semibold text-secondary-foreground hover:bg-secondary/70"
          >
            {t("move.menu")}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {pass && <DropdownMenuItem onSelect={() => setDialog("pass")}>{t("move.pass")}</DropdownMenuItem>}
          {takeOver && <DropdownMenuItem onSelect={() => setDialog("takeOver")}>{t("move.takeOver")}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        {dialog === "pass" && (
          <PassDialog
            questionId={questionId}
            onClose={() => setDialog(null)}
            onPassed={(name) => onPassed?.(name)}
            onGone={() => onGone?.()}
            onCloseAutoFocus={back}
          />
        )}
        {dialog === "takeOver" && takeOver && (
          <TakeOverDialog
            questionId={questionId}
            kind={kind}
            name={takeOver.name}
            onClose={() => setDialog(null)}
            onTakenOver={() => onTakenOver?.()}
            onGone={() => onGone?.()}
            onCloseAutoFocus={back}
          />
        )}
      </Dialog>
    </>
  );
}

/** The people who may receive the item, found by name, and the one picked. */
function PassDialog({
  questionId,
  onClose,
  onPassed,
  onGone,
  onCloseAutoFocus,
}: {
  questionId: string;
  onClose: () => void;
  onPassed: (name: string) => void;
  onGone: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useTranslation("questions");
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const searchId = useId();
  const receivers = useQuery({ ...orpc.questions.receivers.queryOptions({ input: { questionId } }), retry: false, gcTime: 0 });
  const everyone = receivers.data ?? [];
  const found = everyone.filter((p) => p.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const shown = found.slice(0, MOST_LISTED);
  const person = everyone.find((p) => p.id === picked);
  const nameOf = (id: string) => everyone.find((p) => p.id === id)?.name ?? "";
  // The list's one Tab stop: the option last focused, else the one picked, else the first.
  const stop = [focused, picked].find((id) => shown.some((p) => p.id === id)) ?? shown[0]?.id;
  const pass = useMutation(
    orpc.questions.pass.mutationOptions({
      onSuccess: (_, { to }) => {
        onPassed(nameOf(to));
        void queryClient.invalidateQueries({ queryKey: orpc.questions.key() });
        onClose();
      },
      onError: (error) => {
        if (!isGone(error)) return void receivers.refetch();
        onGone();
        onClose();
      },
    }),
  );
  const gone = receivers.error && isGone(receivers.error);
  useEffect(() => {
    if (!gone) return;
    onGone();
    onClose();
  }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it is known
  const roleText = (role: string) => t(`move.role.${role}` as "move.role.member");
  // Arrow keys move between the options, as in a listbox, and from the search into them; Home and End stay the search's own there.
  const onKeyDown = (event: React.KeyboardEvent) => {
    const options = [...(list.current?.querySelectorAll<HTMLElement>("[role=option]") ?? [])];
    const at = options.indexOf(document.activeElement as HTMLElement);
    const keys: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, ...(at < 0 ? {} : { Home: 0, End: options.length - 1 }) };
    const to = keys[event.key];
    if (to === undefined) return;
    options[Math.min(options.length - 1, Math.max(0, to))]?.focus();
    event.preventDefault();
  };
  const sendError = pass.error ? (refusal(pass.error) ?? t("move.failed", { name: nameOf(pass.variables.to) })) : null;
  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
      <DialogTitle>{t("move.title")}</DialogTitle>
      {receivers.isPending && <p className="text-[14px] text-muted">{t("move.loading")}</p>}
      {receivers.error && !isGone(receivers.error) && (
        <p role="alert" className="text-[14px] text-danger">
          {refusal(receivers.error) ?? t("move.loadFailed")}
        </p>
      )}
      {receivers.data && everyone.length === 0 && <p className="text-[14px] text-muted">{t("move.nobody")}</p>}
      {everyone.length > 0 && (
        <div className="flex flex-col gap-2">
          <label htmlFor={searchId} className="text-[13px] font-medium">
            {t("move.search")}
          </label>
          <Input id={searchId} type="search" value={search} onChange={(e) => setSearch(e.target.value)} autoComplete="off" onKeyDown={onKeyDown} />
          {found.length > 0 && (
            <div ref={list} role="listbox" tabIndex={-1} aria-label={t("move.people")} className="flex max-h-64 flex-col overflow-y-auto" onKeyDown={onKeyDown}>
              {shown.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={p.id === picked}
                  aria-disabled={pass.isPending}
                  tabIndex={p.id === stop ? 0 : -1}
                  onFocus={() => setFocused(p.id)}
                  onClick={() => !pass.isPending && setPicked(p.id)}
                  className="flex min-h-11 flex-col items-start rounded-lg px-3 py-2 text-left text-[14px] wrap-anywhere hover:bg-hover aria-selected:bg-soft aria-selected:font-semibold"
                >
                  <span aria-hidden>{p.name}</span>
                  <span aria-hidden className="text-[12.5px] font-normal text-muted">
                    {roleText(p.role)}
                  </span>
                  <span className="sr-only">{t("move.option", { name: p.name, role: roleText(p.role) })}</span>
                </button>
              ))}
            </div>
          )}
          <p role="status" className="px-3 text-[14px] text-muted">
            {found.length === 0 && t("move.noMatch")}
          </p>
          {found.length > MOST_LISTED && <p className="text-[13px] text-muted">{t("move.typeMore")}</p>}
        </div>
      )}
      {sendError && (
        <p role="alert" className="text-[14px] text-danger">
          {sendError}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <DialogClose asChild>
          <Button variant="outline">{t("move.cancel")}</Button>
        </DialogClose>
        <Button disabled={!person || pass.isPending} onClick={() => pass.mutate({ questionId, to: person!.id })}>
          {person ? t("move.passTo", { name: person.name }) : t("move.passToNobody")}
        </Button>
      </div>
    </DialogContent>
  );
}

/** A manager's confirmation that they take the item over from `name`: focus on Cancel. */
function TakeOverDialog({
  questionId,
  kind,
  name,
  onClose,
  onTakenOver,
  onGone,
  onCloseAutoFocus,
}: {
  questionId: string;
  kind: "approval" | "question";
  name: string;
  onClose: () => void;
  onTakenOver: () => void;
  onGone: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useTranslation("questions");
  const queryClient = useQueryClient();
  const cancel = useRef<HTMLButtonElement>(null);
  const take = useMutation(
    orpc.questions.takeOver.mutationOptions({
      onSuccess: () => {
        onTakenOver();
        void queryClient.invalidateQueries({ queryKey: orpc.questions.key() });
        onClose();
      },
      onError: (error) => {
        if (!isGone(error)) return;
        onGone();
        onClose();
      },
    }),
  );
  return (
    <DialogContent
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancel.current?.focus();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <DialogTitle>{t(kind === "approval" ? "move.takeOverTitleApproval" : "move.takeOverTitleQuestion")}</DialogTitle>
      <p className="text-[14px] text-muted">{t("move.takeOverBody", { name })}</p>
      {take.error && !isGone(take.error) && (
        <p role="alert" className="text-[14px] text-danger">
          {refusal(take.error) ?? t("move.takeOverFailed")}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" ref={cancel} onClick={onClose}>
          {t("move.cancel")}
        </Button>
        <Button disabled={take.isPending} onClick={() => take.mutate({ questionId })}>
          {t("move.takeOver")}
        </Button>
      </div>
    </DialogContent>
  );
}
