import { useState } from "react";

/**
 * What `value` was before its last change seen by this component, or undefined until it changes:
 * live feedback animates from it, and what was already there when it mounted never replays.
 */
export function useChangedFrom<T>(value: T): T | undefined {
  const [seen, setSeen] = useState<{ value: T; from?: T }>({ value });
  if (Object.is(seen.value, value)) return seen.from;
  // React's way to keep what an earlier render had: set during render, re-rendered at once.
  setSeen({ value, from: seen.value });
  return seen.value;
}
