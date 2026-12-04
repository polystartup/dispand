import * as React from "react";

/** A checkbox shown as an on/off switch: its `aria-checked`, which the `switch` role requires, follows `checked`. */
function Switch({ checked, ...props }: Omit<React.ComponentProps<"input">, "type" | "role" | "aria-checked">) {
  return <input type="checkbox" role="switch" {...props} checked={checked} aria-checked={checked} />;
}

export { Switch };
