// Put a session's skills into its sandbox: read each one's files from
// skill storage, then unpack them where the agent will find them. The
// worker calls the two halves around a sandbox create (ensureSandbox):
// resolveSkills before it, so a skill that can't be had costs no
// sandbox, and installSkills after it and before the sandbox is bound
// to the session, so a session never holds a sandbox that lacks them.
//
// A skill's files travel as the archive they were uploaded as, and
// `tar` in the sandbox unpacks it: one write and one command per skill
// however many files it has, and a script keeps its executable bit,
// which a file written through the port would not. The archive was
// checked at upload (the api's skill-archive.ts): plain files and
// folders only, none outside the skill's own folder. And the sandbox is
// the agent's to write in anyway, so what unpacks there can reach
// nothing the agent's own shell can't.
//
// What they throw decides the run, as for resolveCredentials. A skill
// whose files are gone, a worker with no skill storage, or an archive
// that will not unpack is a SandboxProvisionError: the session's skills
// are the same on every claim, so retrying can't help, and the driver
// ends the run with the reason. Anything else is rethrown as it is —
// the store, the storage or the sandbox unreachable — and the driver
// retries the bind.

import { SkillName, type SessionSkills } from "@funky/core";
import { type Sandbox, SandboxProvisionError } from "../ports/sandbox-provider";
import type { SkillArchives } from "../ports/skill-archives";
import type { Store } from "../ports/store";

/**
 * The folder a session's skills are unpacked into, one folder per skill
 * under it, named for the skill. Relative: it is resolved from the
 * workspace's root, where the agent's commands start (on E2B,
 * /home/user/skills).
 */
export const SKILLS_DIR = "skills";

/** A skill ready to be put into a sandbox: its name and its files. */
export interface SandboxSkill {
  name: string;
  /** The gzipped tar the skill was uploaded as. */
  archive: Uint8Array;
}

/** How long one skill's unpack may take. An archive unpacks to 30 MiB at
 *  most, so this is a bound on a stuck sandbox, not on a large skill. */
const UNPACK_TIMEOUT_MS = 120_000;

/**
 * Read a session's skills: each one's name from the store, at the
 * version the session holds, and its files from skill storage. No skills
 * is no reads.
 */
export async function resolveSkills(
  store: Pick<Store, "getSkill">,
  archives: SkillArchives | null,
  session: { namespace: string; skills: SessionSkills },
): Promise<SandboxSkill[]> {
  const { namespace, skills } = session;
  if (skills.length === 0) return [];
  if (archives === null) {
    throw new SandboxProvisionError("no skill storage configured: the session's skills need one");
  }
  return Promise.all(
    skills.map(async ({ skillId, version }) => {
      const skill = await store.getSkill({ namespace, skillId, version });
      // A session's skills were checked when its agent config was
      // written, and a skill is never deleted: a store that has lost one
      // will not have it on the next claim either.
      if (skill === undefined) {
        throw new SandboxProvisionError(
          `skill ${skillId} at version ${version} is not in the store`,
        );
      }
      const archive = await archives.get({ namespace, digest: skill.archive });
      // The port answers undefined only when the files are not there,
      // never when storage could not be reached.
      if (archive === undefined) {
        throw new SandboxProvisionError(
          `the files of skill ${skill.name} (${skillId} at version ${version}) are not in skill storage`,
        );
      }
      return { name: skill.name, archive };
    }),
  );
}

/**
 * Unpack each skill into SKILLS_DIR/<name>, replacing whatever is
 * there. Resolves once every skill is in place.
 */
export async function installSkills(
  sandbox: Pick<Sandbox, "writeFile" | "run">,
  skills: readonly SandboxSkill[],
): Promise<void> {
  await Promise.all(
    skills.map(async ({ name, archive }) => {
      // The name goes into a shell command, so it is checked here, at
      // the point of use: core's SkillName is lowercase letters, digits
      // and hyphens, which need no quoting.
      const checked = SkillName.safeParse(name);
      if (!checked.success) {
        throw new SandboxProvisionError(`skill name ${JSON.stringify(name)} is not a valid name`);
      }
      const dir = `${SKILLS_DIR}/${checked.data}`;
      const upload = `/tmp/funky-skill-${checked.data}.tar.gz`;
      await sandbox.writeFile(upload, archive);
      const result = await sandbox.run(
        `rm -rf ${dir} && mkdir -p ${dir} && tar -xzf ${upload} -C ${dir} && rm -f ${upload}`,
        { timeoutMs: UNPACK_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) {
        const reason = (result.stderr || result.stdout).trim().slice(-500);
        throw new SandboxProvisionError(
          `skill ${checked.data} could not be unpacked (exit ${result.exitCode})` +
            (reason === "" ? "" : `: ${reason}`),
        );
      }
    }),
  );
}
