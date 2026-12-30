import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import type { AccessApi, AccessChange, Item } from "./types.ts";
import { AccessLine, WhoHasAccess } from "./WhoHasAccess.tsx";

/** The dialog's calls, bound to the access procedures. */
export const accessApi: AccessApi = {
  get: (item) => api.access.get(item),
  directory: () => api.access.directory(),
  preview: async (change) => (await api.access.preview(change)).items[0]!,
  set: async (change) => {
    // shortcut: checked at save, as the dialog still checks each item on its own; the dialog built on one check replaces this.
    for (const { kind, id, version } of [change, ...(change.with ? [change.with] : [])])
      if ((await api.access.get({ kind, id })).version !== version) return { changed: true };
    const drafted = ({ kind, id, access, grants }: Omit<AccessChange, "version" | "takeOver">) => ({ kind, id, access, grants });
    const second = change.with && drafted(change.with);
    const { items } = await api.access.preview({ ...drafted(change), ...(second ? { with: second } : {}) });
    return api.access.set({ ...change, version: items[0]!.version, ...(second ? { with: { ...second, version: items[1]!.version } } : {}) });
  },
};

/** An item's access line, with its dialog behind Change; nothing while it loads or when it can't be read. */
export function ItemAccess({ item, calls = accessApi }: { item: Item; calls?: AccessApi }) {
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
          onClose={() => {
            setOpen(false);
            void client.invalidateQueries({ queryKey: key });
          }}
          onSaved={setSaved}
        />
      )}
    </>
  );
}
