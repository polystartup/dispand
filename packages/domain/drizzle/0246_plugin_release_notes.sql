CREATE TABLE "plugin_readings" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"sha" text NOT NULL,
	"version" text,
	"run_id" text,
	"status" text NOT NULL,
	"reason" text,
	"facts" jsonb DEFAULT '{"uses":[],"changed":[]}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_readings_status_check" CHECK ("plugin_readings"."status" in ('reading', 'nothingUsed', 'nothingToChange', 'drafted', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "plugins" ADD COLUMN "version" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "notes" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "release_notes_by" text;--> statement-breakpoint
ALTER TABLE "plugin_readings" ADD CONSTRAINT "plugin_readings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_readings" ADD CONSTRAINT "plugin_readings_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_readings" ADD CONSTRAINT "plugin_readings_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_readings_target_idx" ON "plugin_readings" USING btree ("plugin_id","sha");--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_release_notes_by_user_id_fk" FOREIGN KEY ("release_notes_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'note.read', 'job.rerun', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'table.imported', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'trigger.workflowSchedule', 'webhook.received', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'plugin.unscanned', 'plugin.autoUpdated', 'plugin.autoOn', 'plugin.autoOff', 'plugin.notesRead', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.strictPermissionsSwitched', 'workspace.releaseNotesOn', 'workspace.releaseNotesOff', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'profile.passwordReset', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked'));