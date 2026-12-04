import * as React from "react";

/**
 * A checkbox shown as an on/off switch: its `aria-checked`, which the `switch` role requires, follows `checked`. The native
 * checkbox the screens already had, not Radix's Switch (a button): it keeps their markup, look and `checked` as they were.
 */
function Switch({ checked, ...props }: Omit<React.ComponentProps<"input">, "type" | "role" | "aria-checked">) {
  return <input type="checkbox" role="switch" {...props} checked={checked} aria-checked={checked} />;
}

export { Switch };
