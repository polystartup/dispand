-- Runs retention already emptied are never swept again: their proposals lose the row values and memory entries they still held, as a sweep now does (retention/runs.ts).
UPDATE "proposals" SET "outcome" = NULL, "difference" = NULL, "groups" = NULL, "items" = coalesce((
  SELECT jsonb_agg(
    CASE WHEN item->>'tool' IN ('rows_create', 'rows_update', 'memory_add', 'memory_update', 'memory_remove')
      THEN item || jsonb_build_object('contentRemoved', true, 'input', (
        SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(item->'input') WHERE key IN ('id', 'tableId', 'scope')))
      ELSE item END ORDER BY at)
  FROM jsonb_array_elements("proposals"."items") WITH ORDINALITY AS listed(item, at)), '[]'::jsonb)
WHERE "run_id" IN (SELECT "id" FROM "runs" WHERE "content_removed_at" IS NOT NULL);
