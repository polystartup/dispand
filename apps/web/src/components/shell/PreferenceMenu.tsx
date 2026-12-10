import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";

export function PreferenceMenu({ label, current, Icon, children }: { label: string; current: string; Icon: LucideIcon; children: ReactNode }) {
  const name = `${label} (${current})`;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger aria-label={name} title={name} textValue={label} className="gap-1">
        <Icon aria-hidden />
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent aria-label={label} collisionPadding={8} className="min-w-0 max-w-(--radix-dropdown-menu-content-available-width)">
          {children}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}
