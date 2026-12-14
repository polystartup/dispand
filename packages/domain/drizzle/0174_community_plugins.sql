ALTER TABLE "plugins" ADD COLUMN "community" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "plugins" SET "community" = true WHERE "id" IN (SELECT "plugin_id" FROM "skill_packages" WHERE "community");--> statement-breakpoint
-- One with no skill imported has no package to say so: by its source or its marketplace, as `repositoryKey` names GitHub's.
UPDATE "plugins" p SET "community" = true
WHERE NOT EXISTS (SELECT 1 FROM "skill_packages" s WHERE s."plugin_id" = p."id")
  AND EXISTS (
    SELECT 1 FROM "directory_skills" d
    WHERE d."workspace_id" = p."workspace_id"
      AND lower(d."repository") IN (
        SELECT regexp_replace(regexp_replace(lower(u."url"), '^(https://(www\.)?github\.com(:443)?/|git@github\.com:)', 'github.com/'), '(\.git)?/*$', '')
        FROM (SELECT p."url" UNION ALL SELECT m."url" FROM "marketplaces" m WHERE m."id" = p."marketplace_id") u
      )
  );
