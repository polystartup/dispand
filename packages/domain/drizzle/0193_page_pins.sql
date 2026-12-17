-- Which pages each person keeps in their sidebar.
CREATE TABLE "page_pins" (
	"page_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_pins_page_id_user_id_pk" PRIMARY KEY("page_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "page_pins" ADD CONSTRAINT "page_pins_page_id_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_pins" ADD CONSTRAINT "page_pins_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Every page was in its person's sidebar, in the order they were made: each stays there, in its place.
INSERT INTO "page_pins" ("page_id", "user_id", "created_at") SELECT "id", "owner_id", "created_at" FROM "pages" WHERE "kind" = 'page';
