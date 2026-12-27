ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "exported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "held_deliveries" ADD COLUMN "exported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.subscriptionMoved', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.managersOnly', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'note.read', 'job.rerun', 'case.kept', 'case.deleted', 'cases.ran', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'conversation.stepTicked', 'conversation.stepUnticked', 'conversation.stepDeclined', 'conversation.setupPostponed', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'table.imported', 'memory.written', 'agent.updated', 'agent.deleted', 'harness.created', 'harness.updated', 'harness.deleted', 'skill.created', 'skill.updated', 'skill.deleted', 'tool.created', 'tool.updated', 'tool.deleted', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'trigger.urlReplaced', 'trigger.workflowSchedule', 'trigger.held', 'trigger.released', 'trigger.dropped', 'webhook.received', 'table.updated', 'page.renamed', 'page.deleted', 'page.used', 'page.restored', 'page.requestWithdrawn', 'plugin.installed', 'plugin.updated', 'plugin.uninstalled', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'plugin.unscanned', 'plugin.autoUpdated', 'plugin.autoOn', 'plugin.autoOff', 'plugin.notesRead', 'setup.exported', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.runnerPairingRefused', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.organizationRenamed', 'workspace.deleted', 'workspace.held', 'workspace.released', 'workspace.readying', 'workspace.readyingEnded', 'workspace.exported', 'workspace.strictPermissionsSwitched', 'workspace.checkpointChanged', 'workspace.filesLimitChanged', 'workspace.releaseNotesOn', 'workspace.releaseNotesOff', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'team.created', 'team.updated', 'team.deleted', 'profile.updated', 'profile.passwordReset', 'profile.twoFactorEnabled', 'profile.twoFactorDisabled', 'profile.signedIn', 'profile.signedOut', 'profile.passwordChanged', 'profile.providerLinked', 'profile.providerUnlinked', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered', 'connector.granted', 'connector.revoked', 'audit.downloaded', 'token.created', 'token.revoked', 'token.ended'));--> statement-breakpoint
-- An export tells of itself once what it is of was checked, and a move's workspace is held by then: `tell` passes the hold for
-- its mark and its Audit row, as `mark` does, and for its members' notices, which hang on the workspace's own spending row.
CREATE OR REPLACE FUNCTION dispand_past_hold(p_id text, p_table text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(
    pg_catalog.current_setting('dispand.past_hold', true) IN ('migrate', 'delete:' || p_id)
      OR (pg_catalog.current_setting('dispand.past_hold', true) = 'mark:' || p_id AND p_table IN ('workspaces', 'audit'))
      OR (pg_catalog.current_setting('dispand.past_hold', true) = 'tell:' || p_id AND p_table IN ('workspaces', 'audit', 'spending', 'questions')),
    false)
$$;
--> statement-breakpoint
-- Of `p_person_ids`, those who are members of another organization than `p_organization_id`: an export hands over no sign-in of
-- theirs. An install that row-secures memberships can't see them all here, so it provides its own function, and this one refuses.
CREATE OR REPLACE FUNCTION dispand_members_elsewhere(p_organization_id text, p_person_ids text[]) RETURNS SETOF text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.organization_members'::pg_catalog.regclass) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'an install with row-secured memberships provides its own dispand_members_elsewhere';
  END IF;
  RETURN QUERY SELECT DISTINCT m.user_id FROM public.organization_members m
    WHERE m.user_id = ANY (p_person_ids) AND m.organization_id <> p_organization_id;
END
$$;
