CREATE TABLE "agent_tables" (
	"agent_id" text NOT NULL,
	"table_id" text NOT NULL,
	CONSTRAINT "agent_tables_agent_id_table_id_pk" PRIMARY KEY("agent_id","table_id")
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "all_tables" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tables" ADD CONSTRAINT "agent_tables_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tables" ADD CONSTRAINT "agent_tables_table_id_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."tables"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_tables_table_idx" ON "agent_tables" USING btree ("table_id");--> statement-breakpoint
-- A list ("all" is the new column's default) becomes its rows: each id once, a table of the agent's workspace; an id that names none is left out.
UPDATE "agents" SET "all_tables" = false WHERE jsonb_typeof("data_tables") = 'array';--> statement-breakpoint
INSERT INTO "agent_tables" ("agent_id", "table_id")
SELECT DISTINCT a."id", t."id" FROM "agents" a
CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(a."data_tables") = 'array' THEN a."data_tables" ELSE '[]'::jsonb END) AS l("id")
JOIN "tables" t ON t."id" = l."id" AND t."workspace_id" = a."workspace_id";--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "data_tables";