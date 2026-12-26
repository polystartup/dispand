-- Whether a sign-in took the place of another. Nothing reads it: a trigger is opened for a sign-in by its id.
ALTER TABLE "tool_sign_ins" DROP COLUMN "replaces";