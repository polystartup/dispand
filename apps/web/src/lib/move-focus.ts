/**
 * Moves the focus once something finished, unless the person has it elsewhere by then (a field they type in keeps it):
 * only from nowhere, or from inside `from`, what just finished. False while there is no `target` to take it.
 */
export function moveFocus(target: HTMLElement | null | undefined, from?: Element | null): boolean {
  const at = document.activeElement;
  if (at && at !== document.body && !from?.contains(at)) return true;
  if (!target) return false;
  if (target.tabIndex < 0) target.tabIndex = -1;
  target.focus();
  return true;
}
