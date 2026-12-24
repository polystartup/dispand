import { MAX_CHOICES, type FieldSchema } from "@dispand/domain/data/fields";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SaveButton } from "@/components/ui/save";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { randomId } from "../../lib/random-id.ts";

type Row = { id: string; label: string };
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What the dialog would save from its rows. A choice that exists keeps its id whatever its label
 * becomes (cells hold ids, so a rename keeps them); one with a blank label, or the label of another,
 * can't be saved (`invalid`: dropping it would clear its cells). A new row that is blank or a repeat is dropped.
 */
export function choicesToSave(rows: Row[], existing: Row[]) {
  const old = new Set(existing.map((c) => c.id));
  const labels: string[] = [];
  let invalid = false;
  for (const r of rows.filter((r) => old.has(r.id))) {
    if (r.label.trim() === "" || labels.some((l) => same(l, r.label))) invalid = true;
    labels.push(r.label);
  }
  const choices = rows.flatMap((r) => {
    if (old.has(r.id)) return [{ id: r.id, label: r.label.trim() }];
    if (r.label.trim() === "" || labels.some((l) => same(l, r.label))) return [];
    labels.push(r.label);
    return [{ id: r.id, label: r.label.trim() }];
  });
  return { choices, invalid, removed: existing.filter((c) => !choices.some((k) => k.id === c.id)) };
}

/**
 * A single select's choices: rename (the cells keep theirs), remove (the cells that hold it are cleared), add.
 * Mounted only while open, so each opening starts from the field as it is, and stays on that list:
 * the server refuses the save if a colleague added a choice since.
 */
export function ChoicesDialog({ field, onClose, onDone }: { field: FieldSchema; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation("data");
  const [before] = useState<Row[]>(field.choices);
  const [rows, setRows] = useState(before);
  const queryClient = useQueryClient();
  const save = useMutation(
    orpc.fields.update.mutationOptions({
      onSuccess: () => {
        onClose();
        onDone();
      },
      // A colleague changed the choices: opened again, the dialog starts from those there are now. Any other
      // failure reads nothing: the page shows this query, and a failed read would replace it, this dialog included.
      onError: (err) => {
        if ((err as { code?: string }).code === "CONFLICT") void queryClient.invalidateQueries({ queryKey: orpc.tables.get.key() });
      },
    }),
  );
  const { choices, invalid, removed } = choicesToSave(rows, before);
  const unchanged = choices.length === before.length && choices.every((c, i) => c.id === before[i]!.id && c.label === before[i]!.label);
  const edit = (id: string, label: string) => setRows(rows.map((r) => (r.id === id ? { ...r, label } : r)));
  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    save.mutate({ id: field.id, choices, choicesBefore: before.map((c) => c.id) });
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>{t("choices.title", { name: field.name })}</DialogTitle>
        <DialogDescription>{t("choices.text")}</DialogDescription>
        <form onSubmit={submit} className="grid gap-3">
          <ul className="grid gap-2">
            {rows.map((r, i) => (
              <li key={r.id} className="flex items-center gap-2">
                <Input aria-label={t("choices.choice", { n: i + 1 })} value={r.label} onChange={(e) => edit(r.id, e.target.value)} maxLength={100} />
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t("choices.remove", { label: r.label || i + 1 })}
                  onClick={() => setRows(rows.filter((x) => x.id !== r.id))}
                >
                  <X aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
          <Button
            type="button"
            variant="outline"
            className="justify-self-start"
            disabled={rows.length >= MAX_CHOICES}
            onClick={() => setRows([...rows, { id: `c_${randomId().slice(0, 12)}`, label: "" }])}
          >
            <Plus aria-hidden /> {t("choices.add")}
          </Button>
          {invalid && (
            <p role="alert" className="text-[13px] text-danger">
              {t("choices.invalid")}
            </p>
          )}
          {removed.length > 0 && (
            <p role="status" className="text-[13px] text-muted">
              {t("choices.removed", { names: removed.map((c) => `“${c.label}”`).join(", ") })}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("fieldMenu.cancel")}
            </Button>
            <SaveButton mutation={save} disabled={invalid || unchanged}>
              {t("choices.save")}
            </SaveButton>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
