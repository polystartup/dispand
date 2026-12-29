-- A GitHub catalog tool's direct file writes and its server's merge start disabled (`git/floors.ts`): those already
-- installed get them disabled too, once. A manager may turn a file write back on; the merge is refused whatever they set.
UPDATE "tools" SET
  "disabled" = (SELECT jsonb_agg(DISTINCT x) FROM jsonb_array_elements_text("disabled" || '["create_or_update_file","push_files","delete_file","merge_pull_request"]'::jsonb) AS x),
  "permission_revision" = "permission_revision" + 1
WHERE "catalog_id" = 'github' AND "runner_id" IS NULL;
