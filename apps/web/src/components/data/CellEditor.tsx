import { type Cell, cellText, type FieldSchema, parseCellText } from "@dispand/domain/data/fields";
import { Check } from "lucide-react";
import { type KeyboardEvent, useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useText } from "../../lib/message.ts";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { orpc } from "../../lib/api.ts";
import { isNotFound } from "../../lib/refusal.ts";
import { cellLabel } from "./CellView.tsx";

/** How the grid moves after a commit made from the keyboard. */
export type CommitMove = "Tab" | "ShiftTab" | "Enter";

type Props = {
  field: FieldSchema;
  value: Cell;
  /**
   * `"blur"`: the focus went elsewhere, and stays there. May answer whether the value was saved:
   * a text box takes back a text that was refused.
   */
  onCommit: (value: Cell, how?: CommitMove | "blur") => void | Promise<boolean>;
  onCancel: () => void;
  /** In the grid, the editor sits over the cell; in the row detail it is a plain form control. */
  inline?: boolean;
  /** Replaces the cell's text when editing starts by typing a character. */
  initialText?: string;
};

const inputClass = "min-h-11 w-full rounded-md border border-input bg-surface px-2 py-1 text-[14px]";

/**
 * Edits one cell. Text is parsed with the field's rules (`parseCellText`): a value that doesn't
 * fit shows why and isn't committed. Escape cancels. Checkboxes toggle at once in the grid and
 * attachments open the row detail, so neither has an editor here.
 */
export function CellEditor({ field, value, onCommit, onCancel, inline = true, initialText }: Props) {
  if (field.type === "single-select") return <SelectEditor field={field} value={value} onCommit={onCommit} onCancel={onCancel} inline={inline} />;
  if (field.type === "reference") return <ReferenceEditor field={field} value={value} onCommit={onCommit} onCancel={onCancel} inline={inline} />;
  if (field.type === "checkbox") {
    return (
      <label className="grid size-11 place-items-center">
        <input
          type="checkbox"
          aria-label={field.name}
          checked={value === true}
          onChange={(e) => onCommit(e.target.checked)}
          className="size-4 accent-[var(--accent)]"
        />
      </label>
    );
  }
  if (field.type === "attachment") return null;
  return <TextEditor field={field} value={value} onCommit={onCommit} onCancel={onCancel} inline={inline} initialText={initialText} />;
}

function TextEditor({ field, value, onCommit, onCancel, inline, initialText }: Props) {
  const [text, setText] = useState(() => initialText ?? cellText(field, value));
  const { t } = useTranslation("data");
  const reasonText = useText();
  const [problem, setProblem] = useState<string | null>(null);
  const long = field.type === "long-text";
  // Set once the editor committed or cancelled, so the blur that follows doesn't do it again.
  const done = useRef(false);
  // Counts commits and changes: a refusal gives its text back only when nothing came after it.
  const turn = useRef(0);
  // In the row detail, only a value the owner changed is saved: the editor never sends back
  // what it was given, so it can't overwrite a newer value with an older one.
  const [edited, setEdited] = useState(initialText !== undefined);
  // A newer value read while the box is as it was given shows in it: a word added then keeps it.
  const [given, setGiven] = useState(value);
  if (value !== given) {
    setGiven(value);
    if (!edited) {
      setText(cellText(field, value));
      setProblem(null);
    }
  }

  const commit = async (how?: CommitMove | "blur") => {
    if (!inline && !edited) return;
    const parsed = parseCellText(field, text);
    if (!parsed.ok) {
      setProblem(reasonText(parsed.reason));
      return;
    }
    done.current = true;
    setEdited(false);
    const mine = ++turn.current;
    const typed = text;
    const saved = await onCommit(parsed.value, how);
    if (saved !== false || turn.current !== mine) return;
    done.current = false;
    setEdited(true);
    // Newer text may have been read while the save ran.
    setText(typed);
  };
  const cancel = () => {
    done.current = true;
    onCancel();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      // In the grid, Escape only leaves the cell; in the row detail it also closes the panel.
      if (inline) {
        e.preventDefault();
        e.stopPropagation();
      }
      cancel();
    } else if (e.key === "Enter" && (!long || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void commit(long ? undefined : "Enter");
    } else if (e.key === "Tab" && inline) {
      // In the grid, Tab moves to the next cell; in the row detail it moves focus as usual.
      e.preventDefault();
      void commit(e.shiftKey ? "ShiftTab" : "Tab");
    }
  };

  // Focused with the caret after the text, so typing to start editing goes on from the first key.
  // Once, as it opens: left on a value that doesn't fit, the editor stays without taking the focus back.
  const focusOnOpen = useCallback(
    (el: HTMLInputElement | HTMLTextAreaElement | null) => {
      if (!el || !inline || el === document.activeElement) return;
      el.focus();
      if (field.type !== "date") el.setSelectionRange(el.value.length, el.value.length);
    },
    [inline, field.type],
  );

  const common = {
    "aria-label": field.name,
    "aria-invalid": problem !== null,
    ref: focusOnOpen,
    value: text,
    onKeyDown,
    // Leaving the field saves what fits; what doesn't stays, with its reason, until it is fixed.
    onBlur: (e: { target: Element }) => {
      if (done.current) return;
      // Another window took the focus: the editor is still the page's active element, and nothing else here took its place.
      const how = e.target === document.activeElement ? undefined : "blur";
      const parsed = parseCellText(field, text);
      if (parsed.ok) void commit(how);
      else setProblem(reasonText(parsed.reason));
    },
    onChange: (e: { target: { value: string } }) => {
      done.current = false;
      turn.current++;
      setEdited(true);
      setText(e.target.value);
      setProblem(null);
    },
  };
  return (
    <div className={cn(inline && "absolute left-0 top-0 z-20 min-w-full", long && inline && "w-80")}>
      {long ? (
        <textarea {...common} rows={6} className={cn(inputClass, "resize-y")} />
      ) : (
        <input
          {...common}
          type={field.type === "date" ? "date" : field.type === "url" ? "url" : "text"}
          inputMode={field.type === "number" ? "decimal" : undefined}
          className={inputClass}
        />
      )}
      {long && <p className="mt-1 text-[12px] text-faint">{t("cell.save")}</p>}
      {problem && (
        <p role="alert" className="mt-1 rounded-md bg-surface px-2 py-1 text-[12px] text-danger shadow-pop">
          {problem}
        </p>
      )}
    </div>
  );
}

/** A reference: one of the rows of its table, named by their first field (the first 100). */
function ReferenceEditor({ field, ...rest }: Props) {
  const { t } = useTranslation("data");
  const tableId = field.referencesTableId ?? "";
  const table = useQuery(orpc.tables.get.queryOptions({ input: { id: tableId } }));
  const rows = useQuery(orpc.rows.list.queryOptions({ input: { tableId, limit: 100 } }));
  const first = table.data?.fields.find((f) => f.position === 0);
  // Rows read before their table was refused aren't offered.
  const list = isNotFound(rows.error) ? undefined : rows.data;
  const choices = (list?.rows ?? []).map((r) => {
    const label = first ? cellLabel(first, r.values[first.id] ?? null, list!.references, t("cell.hiddenRow")) : "";
    return { id: r.id, label: label || t("cell.untitledRow") };
  });
  return <SelectEditor field={{ ...field, choices }} {...rest} />;
}

function SelectEditor({ field, value, onCommit, onCancel, inline }: Props) {
  const { t } = useTranslation("data");
  const { choices } = field;
  // The list is one Tab stop: the option last focused, else the chosen one, else the first.
  const [focused, setFocused] = useState<string | null>(null);
  const stop = (choices.find((c) => c.id === focused) ?? choices.find((c) => c.id === value) ?? choices[0])?.id;

  // Moving never chooses: a choice is saved at once, so it takes Enter or Space.
  const onOptionKeyDown = (e: KeyboardEvent<HTMLLIElement>, i: number) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    let to: number;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void onCommit(choices[i]!.id);
      return;
    } else if (e.key === "ArrowDown") to = Math.min(i + 1, choices.length - 1);
    else if (e.key === "ArrowUp") to = Math.max(i - 1, 0);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = choices.length - 1;
    else if (e.key.length === 1) {
      // shortcut: one letter at a time, gather letters typed quickly when lists grow past 100 options.
      const starts = (c: { label: string }) => c.label.toLowerCase().startsWith(e.key.toLowerCase());
      const next = choices.findIndex((c, n) => n > i && starts(c));
      to = next >= 0 ? next : choices.findIndex(starts);
    } else return;
    e.preventDefault();
    (e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape from any option closes the inline editor
    <div
      className={cn("rounded-xl bg-surface p-1", inline ? "absolute left-0 top-0 z-20 min-w-48 shadow-pop" : "bg-stripe")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && inline) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <ul role="listbox" aria-label={field.name}>
        {choices.map((c, i) => (
          <li
            key={c.id}
            role="option"
            aria-selected={c.id === value}
            tabIndex={c.id === stop ? 0 : -1}
            // `autoFocus` does nothing on an <li>: focus it here, so the keyboard reaches the list.
            ref={(el) => {
              if (el && inline && c.id === stop && !el.parentElement?.contains(document.activeElement)) el.focus();
            }}
            onClick={() => onCommit(c.id)}
            onFocus={() => setFocused(c.id)}
            onKeyDown={(e) => onOptionKeyDown(e, i)}
            className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[14px] hover:bg-hover focus:bg-hover focus-visible:outline-offset-[-2px]"
          >
            {c.label}
            {c.id === value && <Check size={14} aria-hidden />}
          </li>
        ))}
      </ul>
      {choices.length === 0 && <p className="px-2 py-1.5 text-[13px] text-muted">{t(field.type === "reference" ? "cell.noRows" : "cell.noChoices")}</p>}
      <button
        type="button"
        onClick={() => onCommit(null)}
        className="mt-1 min-h-11 w-full rounded-lg px-2 py-1.5 text-left text-[13px] text-muted hover:bg-hover"
      >
        {t("cell.clear")}
      </button>
    </div>
  );
}
