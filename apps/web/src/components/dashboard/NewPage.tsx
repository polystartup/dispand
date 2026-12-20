import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { cn } from "@/lib/utils";
import { orpc } from "../../lib/api.ts";

/** "New widget page": asks for the title in place, then makes the page and opens it; Escape or Cancel goes back to the button. */
export function NewPage({ className }: { className?: string }) {
  const { t } = useTranslation(["dashboard", "common"]);
  const [title, setTitle] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const create = useMutation(
    orpc.pages.create.mutationOptions({
      onSuccess: (page) => navigate({ to: "/p/$pageId", params: { pageId: page.id } }),
    }),
  );

  if (title === null) {
    return (
      <Button ref={button} variant="outline" className={className} onClick={() => setTitle("")}>
        <Plus aria-hidden /> {t("pages.newWidgets")}
      </Button>
    );
  }
  function cancel() {
    if (create.isPending) return; // too late: the page opens once it is made
    create.reset();
    flushSync(() => setTitle(null));
    button.current?.focus();
  }
  return (
    <form
      className={cn("w-full max-w-md text-left", className)}
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim() !== "" && !create.isPending) create.mutate({ title: title.trim() });
      }}
    >
      <div className="flex flex-wrap gap-2">
        <input
          aria-label={t("pages.newTitle")}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the editor the person asked for
          autoFocus
          required
          value={title}
          maxLength={100}
          placeholder={t("page.titleLabel")}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && cancel()}
          className="min-h-11 w-full rounded-lg border border-input bg-surface px-3 text-[14px] sm:w-auto sm:min-w-48 sm:flex-1"
        />
        <SaveButton pending={create.isPending} disabled={title.trim() === ""}>
          {t("pages.create")}
        </SaveButton>
        <Button type="button" variant="outline" disabled={create.isPending} onClick={cancel}>
          {t("common:actions.cancel")}
        </Button>
      </div>
      {create.error && (
        <p role="alert" className="mt-2 text-[14px] text-danger">
          {(create.error as { code?: string }).code === "BAD_REQUEST" ? create.error.message : t("pages.createFailed")}
        </p>
      )}
    </form>
  );
}
