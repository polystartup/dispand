import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";

export function PreferenceMenu({
  label,
  current,
  Icon,
  children,
  action,
}: {
  label: string;
  current: string;
  Icon: LucideIcon;
  children: ReactNode;
  action: "theme" | "language";
}) {
  const name = `${label} (${current})`;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-account-target={action} aria-label={name} title={name} textValue={label} className="gap-1">
        <Icon aria-hidden />
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent
          aria-label={label}
          collisionPadding={8}
          className="max-h-(--radix-dropdown-menu-content-available-height) min-w-0 max-w-(--radix-dropdown-menu-content-available-width) overflow-y-auto"
        >
          {children}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}
