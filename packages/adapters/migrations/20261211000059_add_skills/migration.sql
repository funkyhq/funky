-- Skills: a folder of files an agent can load on demand (core/skills.ts).
-- A skill's rows say what it is; its files are not here. They are one
-- archive per version, kept behind the SkillArchives port and filed by
-- the SHA-256 of their bytes, which is what `archive` below holds.
--
-- Identity and versions are two tables, as agent configs are: `skills`
-- carries the name and a pointer to the latest version, `skill_versions`
-- one immutable row per upload.
CREATE TABLE skills (
  namespace text NOT NULL,
  id text NOT NULL,
  -- What the agent knows the skill by. It is the skill's, not a
  -- version's: no upload moves it.
  name text NOT NULL,
  -- The latest version; a new upload moves this pointer forward.
  current_version integer NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, id)
);

-- One skill per name in a namespace, structurally: of concurrent creates
-- of one name, exactly one commits. Namespace leads, like every key.
CREATE UNIQUE INDEX skills_one_per_name ON skills (namespace, name);

CREATE TABLE skill_versions (
  namespace text NOT NULL,
  skill_id text NOT NULL,
  version integer NOT NULL,
  -- What the skill does and when to use it: what inference shows the
  -- agent, so it is read without the archive.
  description text NOT NULL,
  -- The digest of the version's files, 64 lowercase hex digits. Not a
  -- foreign key to anything: the archive is a file, written before this
  -- row, so the row never names one that isn't there.
  archive text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, skill_id, version),
  -- Same-namespace, structural: a version lives in its skill's namespace.
  FOREIGN KEY (namespace, skill_id) REFERENCES skills (namespace, id)
);
