import { RadioGroup } from "radix-ui";
import { cn } from "@/lib/utils";

/** A few choices in one row (`className` lays out more), one of them picked: a radio group, which arrow keys move through. */
export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <RadioGroup.Root
      aria-label={label}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={cn("mb-2 grid w-fit grid-flow-col gap-1 rounded-xl bg-active p-1", className)}
    >
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          className="min-h-11 rounded-lg px-3 py-1.5 text-[13px] font-medium text-muted transition hover:text-fg data-[state=checked]:bg-surface data-[state=checked]:text-fg data-[state=checked]:shadow-card"
        >
          {o.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}
