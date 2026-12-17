-- A notice about the workspace's spending is the workspace's: whoever manages it then reads it, so it is addressed to nobody.
-- A workflow run's limit per Job stays its starter's too, who alone may stop the run.
UPDATE "questions" SET "owner_id" = NULL,
  "addressee_id" = CASE WHEN "payload"->'source'->>'kind' = 'workflowRun' THEN "addressee_id" END
WHERE "kind" = 'notice';
