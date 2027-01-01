import type { StepType } from "@dispand/domain/workflows/model";
import { createContext, useContext, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Database, GitBranch, Hourglass, Plus, Repeat, type LucideIcon } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/** The step types the canvas can add, in menu order. */
const choices: { type: StepType; label: "agent" | "data" | "condition" | "loop" | "wait"; icon: LucideIcon }[] = [
  { type: "agent", label: "agent", icon: Bot },
  { type: "data", label: "data", icon: Database },
  { type: "condition", label: "condition", icon: GitBranch },
  { type: "loop", label: "loop", icon: Repeat },
  { type: "wait", label: "wait", icon: Hourglass },
];

/** A workflow only to read (its reader can't change it): no "+" on its canvas, no link made or removed, its step settings disabled. */
export const ReadOnlyCanvas = createContext(false);

/** A "+" that opens the list of step types (not "For each" inside a loop); picking one calls `onPick`. */
export function AddStepMenu({
  onPick,
  label,
  className,
  inLoop = false,
}: {
  onPick: (type: StepType) => void;
  label: string;
  className?: string;
  /** Inside a loop's body: no "For each" (loops can't be nested yet). */
  inLoop?: boolean;
}) {
  const { t } = useTranslation("workflows");
  const trigger = useRef<HTMLButtonElement>(null);
  const picked = useRef(false);
  if (useContext(ReadOnlyCanvas)) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={trigger}
          type="button"
          aria-label={label}
          title={label}
          // React bubbles clicks through portals too: the card under it mustn't take them as a select.
          onClick={(e) => e.stopPropagation()}
          className={cn(
            "touch-area nodrag nopan pointer-events-auto relative grid size-6 place-items-center rounded-full bg-surface text-accent shadow-card transition hover:bg-hover",
            className,
          )}
        >
          <Plus size={14} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="center"
        className="w-44 rounded-xl border-0 p-2 shadow-pop"
        onClick={(e) => e.stopPropagation()}
        onCloseAutoFocus={(e) => {
          if (!picked.current) return;
          picked.current = false;
          // The page has moved to the new step's settings: the focus goes back to the "+" without taking it along.
          e.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
      >
        {choices
          .filter((c) => !inLoop || c.type !== "loop")
          .map(({ type, label, icon: Icon }) => (
            <DropdownMenuItem
              key={type}
              onSelect={() => {
                picked.current = true;
                onPick(type);
              }}
              className="text-[13px]"
            >
              <Icon aria-hidden /> {t(`addStep.${label}`)}
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
