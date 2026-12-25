/** A primitive trigger's config in a plugin's definition: its table and fields by name. */
type ByName<C extends { fieldId: string }> = { table: string; fields?: string[]; conditions?: C[] };

/** A trigger's check in a definition: its table and its row's fields by name. */
type CheckByName<C extends { fieldId: string }> = { wroteIn?: string; rowMeets?: C[] };

/** The fields a primitive trigger's definition names: its watched fields, its conditions', then its check's on the row. */
export const fieldNames = (c: ByName<{ fieldId: string }>, check?: CheckByName<{ fieldId: string }>): string[] =>
  [...(c.fields ?? []), ...(c.conditions ?? []), ...(check?.rowMeets ?? [])].map((x) => (typeof x === "string" ? x : x.fieldId));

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

/** Its check as `triggers.create` takes it: `wroteIn` for its table, and its row's fields by their ids in `ids`, after the config's. */
export function checkByIds<C extends { fieldId: string }, T, F>(check: CheckByName<C>, config: Partial<ByName<{ fieldId: string }>>, wroteIn: T, ids: F[]) {
  const before = (config.fields?.length ?? 0) + (config.conditions?.length ?? 0);
  return {
    ...(check.wroteIn !== undefined ? { wroteIn } : {}),
    ...(check.rowMeets ? { rowMeets: check.rowMeets.map((c, i) => ({ ...c, fieldId: ids[before + i] })) } : {}),
  };
}
