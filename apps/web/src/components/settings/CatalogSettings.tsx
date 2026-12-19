import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormat } from "../../lib/format.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { FormField } from "./parts.tsx";
import { refusal } from "../../lib/refusal.ts";
import type { Tool } from "./ToolSheet.tsx";

/**
 * A catalog tool's settings (its key), as its entry names them: where its owner signs in when
 * the tool was added without them (through a proposal, say). Values are sealed on the server and
 * never shown again. Nothing for an entry without settings.
 */
export function CatalogSettings({
  tool,
  onSaved,
  title,
  refused,
  runId,
}: {
  tool: Tool;
  onSaved: (tool: Tool) => void;
  /** Its heading outside the tool's page (a setup card). */ title?: string;
  /** Said in place of where it stands, once the tool turned its settings down. */ refused?: string;
  /** The conversation whose setup card saves them: its agent carries on once they're set. */ runId?: string;
}) {
  const { t } = useTranslation("tools");
  // Several may share a page (a setup card's rows): each its own ids.
  const id = useId();
  const { list } = useFormat();
  const catalog = useQuery(orpc.tools.catalog.queryOptions({ input: {} }));
  const entry = catalog.data?.find((e) => e.id === tool.catalogId);
  const [values, setValues] = useState<Record<string, string>>({});
  // Typed for the tool as it was then: read again with another address or sign-in, it starts over.
  const [reviewed, setReviewed] = useState(tool.reviewed);
  if (reviewed !== tool.reviewed) {
    setReviewed(tool.reviewed);
    setValues({});
  }
  const [error, setError] = useState<string | null>(null);
  const fill = useMutation(orpc.tools.fillSettings.mutationOptions());
  if (entry?.kind !== "http" || entry.settings.length === 0) return null;

  async function save() {
    setError(null);
    try {
      onSaved(await fill.mutateAsync({ id: tool.id, settings: values, reviewed, ...(runId ? { runId } : {}) }));
      setValues({});
    } catch (e) {
      setError(refusal(e, t("settings.saveFailed"), ["BAD_REQUEST", "CONFLICT", "FORBIDDEN"]));
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3">
      <h2 id={`${id}-title`} className="text-[15px] font-medium">
        {title ?? t("settings.title")}
      </h2>
      <p role="status" className={`text-[13px] ${refused || tool.signIn === "needed" ? "text-danger" : "text-muted"}`}>
        {refused || tool.signIn === "needed"
          ? refused || t("settings.needed", { settings: list(entry.settings.map((s) => s.label)) })
          : t("settings.connected")}
      </p>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {entry.settings.map((s) => (
          <FormField key={s.key} label={s.label} htmlFor={`${id}-${s.key}`} hint={t("catalog.settingHint", { help: s.help })}>
            <Input
              id={`${id}-${s.key}`}
              type="password"
              autoComplete="off"
              value={values[s.key] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [s.key]: e.target.value }))}
              maxLength={4000}
              required
            />
          </FormField>
        ))}
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <Button type="submit" disabled={fill.isPending}>
          {t("settings.save")}
        </Button>
      </form>
    </section>
  );
}
