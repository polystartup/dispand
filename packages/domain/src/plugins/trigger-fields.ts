/** A primitive trigger's config in a plugin's definition: its table and fields by name. */
type ByName<C extends { fieldId: string }> = { table: string; fields?: string[]; conditions?: C[] };

/** The fields a primitive trigger's definition names: its watched fields, then its conditions'. */
export const fieldNames = (c: ByName<{ fieldId: string }>): string[] => [...(c.fields ?? []), ...(c.conditions ?? []).map((x) => x.fieldId)];

/** Its config as `triggers.create` takes it: on `tableId`, each of `fieldNames` replaced by its id in `ids`, in order. */
export function byFieldIds<C extends { fieldId: string }, R extends ByName<C>, T, F>({ table: _table, fields, conditions, ...rest }: R, tableId: T, ids: F[]) {
  const watched = fields?.length ?? 0;
  return {
    ...rest,
    tableId,
    ...(fields ? { fields: ids.slice(0, watched) } : {}),
    ...(conditions ? { conditions: conditions.map((c, i) => ({ ...c, fieldId: ids[watched + i] })) } : {}),
  };
}
