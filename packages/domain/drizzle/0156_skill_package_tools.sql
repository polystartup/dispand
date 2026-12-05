CREATE TABLE "skill_package_tools" (
	"package_id" text NOT NULL,
	"tool_id" text NOT NULL,
	CONSTRAINT "skill_package_tools_package_id_tool_id_pk" PRIMARY KEY("package_id","tool_id")
);
--> statement-breakpoint
ALTER TABLE "skill_package_tools" ADD CONSTRAINT "skill_package_tools_package_id_skill_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."skill_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_package_tools" ADD CONSTRAINT "skill_package_tools_tool_id_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "skill_package_tools_tool_idx" ON "skill_package_tools" USING btree ("tool_id");--> statement-breakpoint
-- A package's list becomes its rows: each id once, a tool of its own workspace; an id that names none is left out.
INSERT INTO "skill_package_tools" ("package_id", "tool_id")
SELECT DISTINCT p."id", t."id" FROM "skill_packages" p
CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(p."required_tool_ids") = 'array' THEN p."required_tool_ids" ELSE '[]'::jsonb END) AS r("id")
JOIN "tools" t ON t."id" = r."id" AND t."workspace_id" = p."workspace_id";--> statement-breakpoint
ALTER TABLE "skill_packages" DROP COLUMN "required_tool_ids";