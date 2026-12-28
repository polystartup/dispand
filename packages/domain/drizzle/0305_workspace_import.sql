CREATE TABLE "held_records" (
	"id" text PRIMARY KEY NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "held_records_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"workspace_id" text NOT NULL,
	"person_id" text NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"record_id" text,
	"conversation_id" text,
	"record" jsonb NOT NULL,
	"record_sealed" text,
	"since_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "import_parts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"starts_at" bigint NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_parts_place" UNIQUE("workspace_id","owner_id","starts_at")
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "subscription_enrollments" ADD COLUMN "enrolled_as" text;--> statement-breakpoint
ALTER TABLE "subscription_enrollments" ADD COLUMN "connect_again" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "held_records" ADD CONSTRAINT "held_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_parts" ADD CONSTRAINT "import_parts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_parts" ADD CONSTRAINT "import_parts_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "held_records_person_idx" ON "held_records" USING btree ("workspace_id","email");--> statement-breakpoint
CREATE INDEX "held_records_record_idx" ON "held_records" USING btree ("record_id");--> statement-breakpoint
CREATE INDEX "held_records_since_idx" ON "held_records" USING btree ("since_at");--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.subscriptionMoved', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.managersOnly', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'note.read', 'job.rerun', 'case.kept', 'case.deleted', 'cases.ran', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'table.imported', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'trigger.workflowSchedule', 'trigger.held', 'trigger.released', 'trigger.dropped', 'webhook.received', 'table.updated', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'page.requestWithdrawn', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'plugin.unscanned', 'plugin.autoUpdated', 'plugin.autoOn', 'plugin.autoOff', 'plugin.notesRead', 'setup.exported', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.held', 'workspace.released', 'workspace.readying', 'workspace.readyingEnded', 'workspace.exported', 'workspace.imported', 'workspace.strictPermissionsSwitched', 'workspace.checkpointChanged', 'workspace.filesLimitChanged', 'workspace.releaseNotesOn', 'workspace.releaseNotesOff', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'team.created', 'team.updated', 'team.deleted', 'profile.updated', 'profile.passwordReset', 'profile.twoFactorEnabled', 'profile.twoFactorDisabled', 'profile.signedIn', 'profile.signedOut', 'profile.passwordChanged', 'profile.providerLinked', 'profile.providerUnlinked', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked', 'audit.downloaded', 'token.created', 'token.revoked', 'token.ended', 'audit.earlier'));--> statement-breakpoint
-- What is held for someone is its workspace's, as any row of it (`0281_hold_triggers`). A part of a file that waits isn't: it is loaded
-- into a workspace still held for a move.
CREATE TRIGGER dispand_held_insert AFTER INSERT ON "held_records" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_update AFTER UPDATE ON "held_records" REFERENCING OLD TABLE AS former NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();--> statement-breakpoint
CREATE TRIGGER dispand_held_delete AFTER DELETE ON "held_records" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION dispand_held_by_workspace();
