ALTER TABLE "pages" DROP CONSTRAINT "pages_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "widgets" DROP CONSTRAINT "widgets_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "widgets" ALTER COLUMN "owner_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "access" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
-- Every page an agent built has no owner until now, and every member opens it: Workspace. A widget page stays its person's.
UPDATE "pages" SET "access" = 'workspace' WHERE "owner_id" IS NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD CONSTRAINT "pages_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widgets" ADD CONSTRAINT "widgets_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pages" ADD CONSTRAINT "pages_access_check" CHECK ("pages"."access" in ('private', 'workspace'));--> statement-breakpoint
-- A purged person's Private pages go with them, so none is left private to nobody; their Workspace pages stay, with no owner,
-- and so do the widgets they added (`widgets.owner_id` set null).
CREATE OR REPLACE FUNCTION dispand_person_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.runs WHERE owner_id = OLD.id AND conversation_id = id AND shared_at IS NULL;
  DELETE FROM public.pages WHERE owner_id = OLD.id AND access = 'private';
  RETURN OLD;
END $$;
