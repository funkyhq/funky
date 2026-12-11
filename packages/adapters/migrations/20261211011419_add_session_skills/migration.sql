-- A session holds the skills it started with (core SessionSkills): a
-- list of { skillId, version }, settled from its pinned agent config
-- version when the session is created. An entry the config leaves
-- without a version gets the skill's latest at that moment, so a later
-- upload never changes what a session already has. Not foreign keys: a
-- skill and its versions are never deleted. Sessions created before
-- this ran had no skills, which is []. The default fills them in and is
-- then dropped, so a write that leaves the column out is refused rather
-- than silently given [].
ALTER TABLE sessions ADD COLUMN skills jsonb NOT NULL DEFAULT '[]';
ALTER TABLE sessions ALTER COLUMN skills DROP DEFAULT;
