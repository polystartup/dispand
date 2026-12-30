import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { invalidatePaths, staleQueries } from "../../lib/query-client.ts";
import type { AccessApi, Extra, ExtraOf, Item } from "./types.ts";
import { AccessLine, WhoHasAccess } from "./WhoHasAccess.tsx";

/** The dialog's calls, bound to the access procedures. */
export const accessApi: AccessApi = {
  get: (item) => api.access.get(item),
  directory: () => api.access.directory(),
  preview: (change) => api.access.preview(change),
  set: (change) => api.access.set(change),
};

/** An item's access line, with its dialog behind Change; nothing while it loads or when it can't be read. `extra`: what its kind adds. */
export function ItemAccess({ item, calls = accessApi, extra, extraOf }: { item: Item; calls?: AccessApi; extra?: Extra; extraOf?: ExtraOf }) {
  const client = useQueryClient();
  const key = ["access", item.kind, item.id];
  const state = useQuery({ queryKey: key, queryFn: () => calls.get(item), retry: false });
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState("");
  return (
    <>
      {state.data && <AccessLine state={state.data} onChange={() => setOpen(true)} />}
      {saved && (
        <p role="status" className="sr-only">
          {saved}
        </p>
      )}
      {open && (
        <WhoHasAccess
          item={item}
          api={calls}
          extra={extra ?? extraOf?.(item)}
          extraOf={extraOf}
          onClose={() => {
            setOpen(false);
            void client.invalidateQueries({ queryKey: key });
          }}
          onSaved={(message) => {
            setSaved(message);
            // What lists it reads it again: a trigger's sheet, an agent's page.
            // Once read again, so what is told of it is as saved (an agent's consults, opened with it).
            void invalidatePaths(client, staleQueries([["access", "set"]])).then(() => extra?.onSaved?.());
          }}
        />
      )}
    </>
  );
}
