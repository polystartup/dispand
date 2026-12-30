import { useMutation, useQuery } from "@tanstack/react-query";
import { Pin } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { orpc } from "../../lib/api.ts";
import { useAskForPage } from "../../lib/ask-agent.ts";
import { isReader } from "../../lib/roles.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import { PageMenu } from "./PageMenu.tsx";

/**
 * A page's title as `children` shows it, and its "…" menu: Rename edits the title in place. `pinButton` also shows its pin, where there is room.
 * A Read-only person gets the title alone: renaming, pinning and the versions are a member's.
 */
export function PageTitle(props: TitleProps) {
  const reader = isReader(useWorkspaces().current?.role);
  return reader ? props.children(props.page.title) : <EditableTitle {...props} />;
}

type TitleProps = {
  page: { id: string; title: string; edits: boolean };
  built: boolean;
  pinButton?: boolean;
  inputClass?: string;
  menuClass?: string;
  onRestored?: (version: number) => void;
  children: (title: string) => ReactNode;
};

function EditableTitle({ page, built, pinButton, inputClass, menuClass, onRestored, children }: TitleProps) {
  const { t } = useTranslation("dashboard");
  const [title, setTitle] = useState<string | null>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const pages = useQuery(orpc.pages.list.queryOptions());
  const rename = useMutation(orpc.pages.rename.mutationOptions());
  const pin = useMutation(orpc.pages.setPinned.mutationOptions());
  const listed = pages.data?.find((p) => p.id === page.id);
  const pinned = pin.isPending ? pin.variables.pinned : listed?.pinnedAt != null;
  const ask = useAskForPage();
  // One at a time: a second click before the first settles could reach the server before it.
  const setPinned = () => !pin.isPending && pin.mutate({ id: page.id, pinned: !pinned });
  const shown = rename.isPending ? rename.variables.title : page.title;

  function save() {
    const next = title?.trim() ?? "";
    setTitle(null);
    if (next !== "" && next !== shown) rename.mutate({ id: page.id, title: next });
  }

  return (
    <>
      <div className="flex items-center gap-1">
        {title === null ? (
          children(shown)
        ) : (
          <input
            aria-label={t("page.titleLabel")}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person asked for
            autoFocus
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              // Leaving the input saves it; the focus goes back to the menu that opened it.
              if (e.key === "Enter") menu.current?.focus();
              if (e.key === "Escape") {
                flushSync(() => setTitle(null));
                menu.current?.focus();
              }
            }}
            className={cn("min-h-11 w-full min-w-0 flex-1 rounded-lg", inputClass)}
          />
        )}
        {pinButton && (
          <Button
            variant="ghost"
            aria-pressed={pinned}
            aria-label={t("page.pinLabel", { title: page.title })}
            onClick={setPinned}
            className={cn("max-sm:hidden", pinned ? "text-accent" : "text-muted")}
          >
            <Pin aria-hidden className={cn(pinned && "fill-current")} /> {t("page.pin")}
          </Button>
        )}
        <PageMenu
          ref={menu}
          className={menuClass}
          page={page}
          built={built}
          pinned={pinned}
          onPin={setPinned}
          onRename={() => setTitle(shown)}
          onAsk={() => void ask(t("page.changeDraft", { title: shown }), page.id)}
          onRestored={onRestored}
        />
      </div>
      {(rename.isError || pin.isError) && (
        <p role="alert" className="text-[14px] text-danger">
          {t(rename.isError ? "page.renameFailed" : "page.pinFailed")}
        </p>
      )}
    </>
  );
}
