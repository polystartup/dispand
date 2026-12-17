CREATE TABLE "artifact_consents" (
	"artifact_id" text NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "artifact_consents_artifact_id_user_id_pk" PRIMARY KEY("artifact_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "artifact_consents" ADD CONSTRAINT "artifact_consents_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_consents" ADD CONSTRAINT "artifact_consents_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_consents_user_idx" ON "artifact_consents" USING btree ("user_id");