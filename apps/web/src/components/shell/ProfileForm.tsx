import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { SaveButton } from "@/components/ui/save";
import { Textarea } from "@/components/ui/textarea";
import { orpc } from "../../lib/api.ts";

const MAX = 1000;

/**
 * What the person knows and can answer: one text, shown to agents in every workspace they belong to. Shows only what
 * this page read once it opened: the profile of whoever is signed in now, never a cached one.
 */
export function ProfileForm() {
  const { t, i18n } = useTranslation(["shell", "common"]);
  const id = useId();
  const query = useQuery(orpc.profile.get.queryOptions());
  const current = { ...query, data: query.isFetchedAfterMount && query.isSuccess ? query.data : undefined };
  // What is typed, once editing; until then the field shows the saved text.
  const [typed, setTyped] = useState<string | null>(null);
  const save = useMutation(orpc.profile.update.mutationOptions());
  const value = typed ?? current.data?.description ?? "";
  // The server trims before it counts.
  const count = value.trim().length;
  const tooLong = count > MAX;
  const number = new Intl.NumberFormat(i18n.language);
  return (
    <section className="space-y-2">
      <label htmlFor={id} className="block text-[15px] font-medium">
        {t("profile.description")}
      </label>
      <Textarea
        id={id}
        value={value}
        disabled={!current.data}
        onChange={(e) => {
          setTyped(e.target.value);
          save.reset();
        }}
        aria-invalid={tooLong}
        rows={6}
      />
      <p className={`text-right text-[13px] ${tooLong ? "text-danger" : "text-muted"}`}>
        {t("profile.counter", { used: number.format(count), max: number.format(MAX) })}
      </p>
      {(current.error ?? save.error) && (
        <p role="alert" className="text-[13px] text-danger">
          {(current.error ?? save.error)!.message}
        </p>
      )}
      <div className="flex items-center justify-end gap-3">
        <p role="status" className="text-[13px] text-muted">
          {save.isSuccess ? t("profile.saved") : ""}
        </p>
        <SaveButton type="button" pending={save.isPending} disabled={!current.data || tooLong} onClick={() => save.mutate({ description: value })}>
          {t("common:actions.save")}
        </SaveButton>
      </div>
    </section>
  );
}
