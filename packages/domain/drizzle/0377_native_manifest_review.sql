-- The plugin review reads every manifest file the CLIs read: a native revision pinned with a `.cursor-plugin`
-- manifest is approved again on its review before it reaches a session.
UPDATE "plugins" SET "native_digest" = NULL, "native_sha" = NULL, "native_scan_digest" = NULL
WHERE "id" IN (SELECT "plugin_id" FROM "plugin_native_files" WHERE "path" = '.cursor-plugin/plugin.json');--> statement-breakpoint
DELETE FROM "plugin_native_files" WHERE "plugin_id" IN (SELECT "plugin_id" FROM "plugin_native_files" WHERE "path" = '.cursor-plugin/plugin.json');
