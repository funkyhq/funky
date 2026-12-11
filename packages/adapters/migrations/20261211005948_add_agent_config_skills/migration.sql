-- An agent config version names the skills it uses (core AgentSkills):
-- a list of { skillId, version? }, where a missing version means the
-- skill's latest. The entries are not foreign keys: the store checks
-- each one when the version is written, and a skill is never deleted.
-- Versions saved before this ran had no skills, which is []. The default
-- fills them in and is then dropped, so a write that leaves the column
-- out is refused rather than silently given [].
ALTER TABLE agent_config_versions ADD COLUMN skills jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_config_versions ALTER COLUMN skills DROP DEFAULT;
