import shell from "#web-shell";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { type ComponentType, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { api } from "../../lib/api.ts";
import { useWorkspaces } from "../../lib/workspace.tsx";
import type { WorkspaceSwitcherProps } from "../../shell/contract.ts";
import { ShellPlace, useShellText } from "./ShellPlace.tsx";

export type { WorkspaceSwitcherProps };

/** Lists workspaces inside the picker, or supplies its own switcher when there are several. It has no Create: `createWorkspace` and `t` are a shell's. */
export function WorkspaceSwitcher({ workspaces, current, switchTo, inPicker }: WorkspaceSwitcherProps) {
  const { t } = useTranslation("shell");
  if (inPicker) {
    return (
      <ul className="space-y-1">
        {workspaces.map((workspace) => (
          <li key={workspace.workspaceId}>
            <button
              type="button"
              aria-current={workspace.workspaceId === current.workspaceId ? "true" : undefined}
              className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm hover:bg-hover aria-[current=true]:bg-hover"
              onClick={() => switchTo(workspace.workspaceId)}
            >
              <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
              {workspace.workspaceId === current.workspaceId && <Check size={16} aria-hidden />}
            </button>
          </li>
        ))}
      </ul>
    );
  }
  if (workspaces.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t("workspace.switch", { name: current.name })}
        className="mb-2 flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-[14px] font-medium transition hover:bg-hover data-[state=open]:bg-hover"
      >
        <span className="min-w-0 flex-1 truncate">{current.name}</span>
        <ChevronsUpDown size={14} className="text-faint" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 rounded-xl border-0 p-2 shadow-pop">
        <DropdownMenuRadioGroup value={current.workspaceId} onValueChange={switchTo}>
          {workspaces.map((x) => (
            <DropdownMenuRadioItem key={x.workspaceId} value={x.workspaceId}>
              <span className="truncate">{x.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The build's switcher, shown with one workspace too, or the public switcher. */
export const workspaceSwitcherSlot: { Component: ComponentType<WorkspaceSwitcherProps> } = { Component: shell.workspaceSwitcher ?? WorkspaceSwitcher };

/**
 * The slot's switcher for the tab's workspace, once it is pinned. A switch opens a new conversation in the
 * other workspace: the current page's ids belong to this one. A shell's switcher that fails shows the
 * public one.
 */
export function WorkspaceSwitcherSlot({
  inPicker,
  onNavigate,
  onCreatingChange,
}: { inPicker?: boolean; onNavigate?: () => void; onCreatingChange?: (pending: boolean) => void } = {}) {
  const { workspaces, current } = useWorkspaces();
  const navigate = useNavigate();
  const t = useShellText();
  if (!current) return null;
  const { Component } = workspaceSwitcherSlot;
  const switchTo = (workspaceId: string) => {
    onNavigate?.();
    void navigate({ to: "/", search: { w: workspaceId } });
  };
  // In `current`'s organization: the page's calls carry its headers.
  const createWorkspace = async (name: string) => {
    onCreatingChange?.(true);
    try {
      switchTo((await api.workspace.create({ name })).workspaceId);
    } finally {
      onCreatingChange?.(false);
    }
  };
  const props = { workspaces, current, switchTo, createWorkspace, t, inPicker };
  if (Component === WorkspaceSwitcher) return <WorkspaceSwitcher {...props} />;
  return (
    <ShellPlace fallback={() => <WorkspaceSwitcher {...props} />}>
      <Component {...props} />
    </ShellPlace>
  );
}

/** A shell can offer creation in a workspace even when there is nowhere else to switch. */
export function hasWorkspacePicker(count: number) {
  return count > 1 || (count === 1 && workspaceSwitcherSlot.Component !== WorkspaceSwitcher);
}

/** Opens from the account popup. Dismissal restores its trigger; switching goes to a new conversation there. */
export function WorkspacePickerDialog({
  open,
  onOpenChange,
  onNavigate,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate?: () => void;
  returnFocus?: () => void;
}) {
  const { t } = useTranslation(["shell", "common"]);
  const switching = useRef(false);
  const [creating, setCreating] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => !creating && onOpenChange(next)}>
      <DialogContent
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          if (switching.current) {
            event.preventDefault();
            switching.current = false;
          } else if (returnFocus) {
            event.preventDefault();
            returnFocus();
          }
        }}
      >
        <DialogTitle className="pr-10">{t("workspace.pickerTitle")}</DialogTitle>
        <fieldset disabled={creating} className="min-w-0">
          <WorkspaceSwitcherSlot
            inPicker
            onCreatingChange={setCreating}
            onNavigate={() => {
              switching.current = true;
              onOpenChange(false);
              onNavigate?.();
            }}
          />
        </fieldset>
        <DialogClose
          disabled={creating}
          aria-label={t("common:actions.close")}
          className="absolute right-2 top-2 grid size-11 place-items-center rounded-lg text-muted hover:bg-hover"
        >
          <X size={16} aria-hidden />
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}
