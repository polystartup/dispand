import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FileText, Plus } from "lucide-react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { orpc } from "../../lib/api.ts";

type Form = { type: "workflow-form"; workflowId: string } | { type: "trigger-form"; triggerId: string };

/** Puts the form that starts a workflow or a trigger on one of the person's pages, or on a new one named after it, then links that page. */
export function AddToPage({ form, name, disabled, size }: { form: Form; name: string; disabled?: boolean; size?: "sm" }) {
  const { t } = useTranslation("dashboard");
  const pages = useQuery({ ...orpc.pages.list.queryOptions(), select: (all) => all.filter((page) => !page.built) });
  const create = useMutation(orpc.pages.create.mutationOptions());
  const add = useMutation(orpc.widgets.create.mutationOptions());
  const remove = useMutation(orpc.pages.delete.mutationOptions());
  const [on, setOn] = useState<{ id: string; title: string } | null>(null);
  const error = create.error ?? add.error;

  async function put(page?: { id: string; title: string }) {
    create.reset();
    add.reset();
    let made: { id: string } | undefined;
    try {
      const to = page ?? (made = await create.mutateAsync({ title: name }));
      await add.mutateAsync({ ...form, pageId: to.id });
      setOn(to);
    } catch {
      // Shown below, as `error`. The page made for this form goes too: it would stay empty, and the next try makes another.
      if (made) await remove.mutateAsync({ id: made.id }).catch(() => {});
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {/* Not a role="status": the workflow editor keeps the one for its save state. */}
      <span aria-live="polite" className="min-w-0 truncate text-[13px] text-muted">
        {on && (
          <Trans
            t={t}
            i18nKey="addTo.on"
            values={{ title: on.title }}
            components={{ go: <Link to="/p/$pageId" params={{ pageId: on.id }} className="text-accent underline" /> }}
          />
        )}
      </span>
      {error && (
        <span role="alert" className="text-[13px] text-danger">
          {(error as { code?: string }).code === "BAD_REQUEST" ? error.message : t("addTo.failed")}
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size={size}
            aria-label={t("addTo.label", { name })}
            disabled={disabled || pages.isPending || create.isPending || add.isPending || remove.isPending}
          >
            {t("addTo.button")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56 rounded-xl border-0 p-2 shadow-pop">
          {pages.data?.map((page) => (
            <DropdownMenuItem key={page.id} onSelect={() => void put(page)} className="text-[13px]">
              <FileText aria-hidden /> <span className="truncate">{page.title}</span>
            </DropdownMenuItem>
          ))}
          {!!pages.data?.length && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => void put()} className="text-[13px]">
            <Plus aria-hidden /> {t("pages.new")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
