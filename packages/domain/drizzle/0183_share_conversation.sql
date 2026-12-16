-- A conversation's person shares it, and stops: how many times, and what each session began under.
ALTER TABLE "audit" DROP CONSTRAINT "audit_action_check";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "share_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "share_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "audit" ADD CONSTRAINT "audit_action_check" CHECK ("audit"."action" in ('job.created', 'job.queued', 'job.started', 'job.grantIssued', 'job.paused', 'job.turn', 'job.turnInterrupt', 'job.reopened', 'job.chatSelection', 'job.woken', 'job.steered', 'job.waiting', 'job.finished', 'job.failed', 'job.skipped', 'job.failureAcknowledged', 'checkpoint.reached', 'checkpoint.answered', 'question.asked', 'question.answered', 'question.awaitingConsent', 'question.consented', 'question.expired', 'question.refused', 'question.rerouted', 'question.unanswered', 'consult.asked', 'consult.ended', 'conversation.shared', 'conversation.unshared', 'platform.call', 'tool.call', 'tool.moved', 'poll.run', 'poll.itemRetried', 'event.recorded', 'memory.written', 'agent.updated', 'harness.updated', 'skill.updated', 'tool.updated', 'tool.signedIn', 'trigger.created', 'trigger.updated', 'trigger.deleted', 'plugin.decided', 'plugin.nativeGranted', 'plugin.nativeApproved', 'plugin.nativeWanted', 'plugin.nativeDeclined', 'plugin.nativeDeclineCleared', 'workspace.created', 'workspace.renamed', 'workspace.runnerRegistered', 'workspace.runnerRevoked', 'workspace.harnessMoved', 'workspace.subscriptionEnrolled', 'workspace.subscriptionEnded', 'workspace.memberRemoved', 'workspace.memberAssigned', 'workspace.organizationMemberRemoved', 'workspace.ownershipTransferred', 'workspace.personArchived', 'workspace.personPurged', 'workspace.personRestored', 'workspace.retentionChanged', 'workspace.contentRemoved', 'workspace.invited', 'workspace.invitationRevoked', 'workspace.invitationAccepted', 'profile.updated', 'budget.set', 'budget.warned', 'budget.reached', 'budget.answered', 'budget.stopped', 'budget.resumed', 'budget.jobLimitReached', 'budget.jobLimitAnswered'));--> statement-breakpoint
-- A deleted person's shared conversations stay, those with their Stem too, with what each consulted: their runs then have
-- no agent, as a deleted agent's, and keep its name. The names are schema-qualified: it also fires inside the purge,
-- whose search_path is pinned.
CREATE OR REPLACE FUNCTION dispand_person_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.runs WHERE owner_id = OLD.id AND conversation_id = id AND shared_at IS NULL;
  DELETE FROM public.runs r
  WHERE r.agent_id IN (SELECT id FROM public.agents WHERE owner_id = OLD.id AND built_in = 'assistant')
    AND NOT EXISTS (SELECT 1 FROM public.runs c WHERE c.id = r.conversation_id AND c.shared_at IS NOT NULL);
  UPDATE public.runs r SET agent_name = a.name FROM public.agents a
  WHERE a.id = r.agent_id AND a.owner_id = OLD.id AND a.built_in = 'assistant';
  DELETE FROM public.agents WHERE owner_id = OLD.id AND built_in = 'assistant';
  RETURN OLD;
END $$;
