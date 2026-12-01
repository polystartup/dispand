CREATE TABLE "spending_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"spending_id" text NOT NULL,
	"step_run_id" text NOT NULL,
	"connection" text NOT NULL,
	"micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "spending_reservations" ADD CONSTRAINT "spending_reservations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spending_reservations" ADD CONSTRAINT "spending_reservations_spending_id_spending_id_fk" FOREIGN KEY ("spending_id") REFERENCES "public"."spending"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "spending_reservations_spending_idx" ON "spending_reservations" USING btree ("spending_id");--> statement-breakpoint
CREATE INDEX "spending_reservations_step_idx" ON "spending_reservations" USING btree ("step_run_id");--> statement-breakpoint
ALTER TABLE "spending" DROP COLUMN "reserved_micros";