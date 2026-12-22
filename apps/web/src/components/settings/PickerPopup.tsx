import { ChevronDown } from "lucide-react";
import { useId, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { PhoneSettings, PhoneSheetContent, usePhone } from "../assistant/PhoneSettings.tsx";
import type { Column, OneColumn } from "./HarnessModelPicker.tsx";

/** A button that opens the picker: a popover, or on a phone a bottom sheet with one list at a time. */
export function PickerPopup({
  title,
  trigger,
  note,
  side,
  className,
  modal,
  scope = null,
  before,
  after,
  children,
}: {
  title: string;
  trigger: ReactElement;
  /** Said beside the button. */
  note?: ReactNode;
  side?: ComponentProps<typeof PopoverContent>["side"];
  /** The popover's width. */
  className: string;
  /** Inside a form's own sheet: the popover's lists still scroll. */
  modal?: boolean;
  /** Whose the settings are, said under a phone's rows. */
  scope?: string | null;
  /** Messages above and below the lists; a phone shows both below. */
  before?: ReactNode;
  after?: ReactNode;
  /** The picker itself: `oneColumn` on a phone, and `close` for a choice that ends it. */
  children: (oneColumn: OneColumn | undefined, close: () => void) => ReactNode;
}) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState<Column | null>(null);
  const openedRef = useRef<Column>(null);
  function toggle(next: boolean) {
    setOpen(next);
    if (!next) setColumn(null);
  }
  const picker = children(
    phone
      ? {
          onPick: () => setColumn(null),
          render: (parts) => (
            <PhoneSettings
              {...parts}
              title={title}
              column={column}
              onColumn={setColumn}
              openedRef={openedRef}
              scope={scope}
              alerts={
                <>
                  {before}
                  {after}
                </>
              }
            />
          ),
        }
      : undefined,
    () => toggle(false),
  );
  const Root = phone ? Sheet : Popover;
  const Trigger = phone ? SheetTrigger : PopoverTrigger;
  return (
    <Root
      open={open}
      onOpenChange={(next) => {
        // Neither a fresh opening nor a closing sheet has a row to hand the focus back to.
        openedRef.current = null;
        toggle(next);
      }}
      modal={phone || modal}
    >
      <div className="flex flex-wrap items-center gap-x-1">
        <Trigger asChild>{trigger}</Trigger>
        {note}
      </div>
      {phone ? (
        <PhoneSheetContent column={column} onBack={() => setColumn(null)}>
          {picker}
        </PhoneSheetContent>
      ) : (
        <PopoverContent
          side={side}
          collisionPadding={8}
          aria-label={title}
          className={cn("max-h-[var(--radix-popover-content-available-height)] overflow-auto rounded-xl p-0", className)}
        >
          {before}
          {picker}
          {after}
        </PopoverContent>
      )}
    </Root>
  );
}

/** A form's picker: a labelled button showing the choice, which opens the lists. */
export function PickerField({
  label,
  value,
  className,
  buttonProps,
  labelHidden,
  children,
}: {
  label: string;
  /** Its label is said by a heading above it: read by screen readers only. */
  labelHidden?: boolean;
  value: string;
  className: string;
  buttonProps?: Pick<ComponentProps<"button">, "disabled" | "aria-invalid" | "aria-describedby">;
  children: ComponentProps<typeof PickerPopup>["children"];
}) {
  const id = useId();
  return (
    <div className="min-w-0">
      <p id={id} className={labelHidden ? "sr-only" : "mb-1.5 text-[13px] font-medium text-muted"}>
        {label}
      </p>
      <PickerPopup
        title={label}
        modal
        className={className}
        trigger={
          <Button {...buttonProps} type="button" variant="outline" aria-labelledby={`${id} ${id}-value`} className="w-full min-w-0 justify-between font-normal">
            <span id={`${id}-value`} className="truncate">
              {value}
            </span>
            <ChevronDown aria-hidden className="size-3.5 shrink-0" />
          </Button>
        }
      >
        {children}
      </PickerPopup>
    </div>
  );
}
