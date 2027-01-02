-- A Private harness's model key is now its owner's money: no budget holds its work, and it costs the workspace nothing.
-- A key saved on one before may be the workspace's, so it is removed and its owner types their own. Nothing else changes:
-- Workspace and CLI harnesses keep theirs, and an OpenAI-compatible one with no key has nothing to remove.
UPDATE "harnesses" SET "api_key_sealed" = NULL WHERE "access" = 'private' AND "type" = 'cloud' AND "api_key_sealed" IS NOT NULL;
