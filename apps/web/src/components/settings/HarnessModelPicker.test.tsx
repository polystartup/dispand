// @vitest-environment jsdom
import "../../test/jsdom-shims.ts";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { ModelEffortPicker } from "./HarnessModelPicker.tsx";

test("search reveals collapsed plugin agents by their qualified name", async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  render(
    <ModelEffortPicker
      models={[]}
      model=""
      effort={null}
      onModelChange={vi.fn()}
      onEffortChange={vi.fn()}
      showEffort={false}
      agentPicker={{
        selectedId: "standalone",
        onSelect: select,
        agents: [
          { id: "standalone", name: "wren" },
          { id: "plugin-wren", name: "wren", plugin: { name: "Intent" } },
          { id: "plugin-ember", name: "ember", plugin: { name: "Intent" } },
        ],
      }}
    />,
  );
  await user.click(screen.getByRole("button", { name: /Intent/ }));
  expect(screen.queryByRole("group", { name: "Intent" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Search agents" }));
  const search = screen.getByRole("textbox", { name: "Search agents" });
  await user.type(search, "intent/wr");
  const group = screen.getByRole("group", { name: "Intent" });
  await user.click(within(group).getByRole("button", { name: "wren" }));
  expect(select).toHaveBeenCalledWith("plugin-wren");
  expect(screen.queryByRole("button", { name: "ember" })).toBeNull();
});
