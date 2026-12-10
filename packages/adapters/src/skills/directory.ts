// The SkillArchives port over a directory: one file per archive, at
//
//   <dir>/<SHA-256 of the namespace>/<the archive's digest>
//
// The directory is whatever the deployment mounts there, and it must be
// the same storage in the api, which writes, and the worker, which
// reads: a volume both containers share, or a bucket mounted into each.
// Funky sees only a path, so it needs no client for any one storage
// service.
//
// The namespace is hashed, not used as a folder name, because a
// namespace is any string: one could be `..`, hold a `/`, run past a
// file name's length, or differ from another only in case on a file
// system that folds it. A hash is none of those, and two namespaces
// never share one. (To find a namespace's folder by hand:
// `printf %s "$NAMESPACE" | sha256sum`.)
//
// What the port's promises rest on here:
// - Whole or absent: an archive is written under a name of its own and
//   renamed into place once it is all on disk, so no reader opens half
//   of one, and a writer that dies leaves a `.partial-…` file that no
//   get ever reads.
// - Idempotent: a second put of the same bytes renames over the first
//   with the same bytes.
// - Absent is not unreachable: this adapter never creates `dir`. Were it
//   to, a mount that is missing would fill a folder on the container's
//   own disk, and every upload would be lost at the next restart with
//   no error anywhere. A `dir` that isn't there rejects both calls.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SkillArchives } from "@funky/agent";
import { SkillArchiveDigest } from "@funky/core";

export interface DirectorySkillArchivesOptions {
  /** Where archives are kept. It must already exist, and be the same
   *  storage wherever archives are put and got. */
  dir: string;
}

export function createDirectorySkillArchives(
  options: DirectorySkillArchivesOptions,
): SkillArchives {
  const root = options.dir;
  const folder = (namespace: string) => join(root, sha256(namespace));
  const missingRoot = () => new Error(`skill archives: the directory ${root} does not exist`);

  return {
    async put(namespace, archive) {
      const digest = sha256(archive);
      const dir = folder(namespace);
      // One level, never recursive: the namespace's folder is ours to
      // create, `dir` is not.
      await mkdir(dir).catch((error: unknown) => {
        if (hasCode(error, "EEXIST")) return;
        throw hasCode(error, "ENOENT") ? missingRoot() : error;
      });
      const partial = join(dir, `.partial-${randomUUID()}`);
      try {
        const file = await open(partial, "wx");
        try {
          await file.writeFile(archive);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(partial, join(dir, digest));
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {});
        throw error;
      }
      return digest;
    },

    async get({ namespace, digest }) {
      // Not a digest, so not an archive — and never a path.
      if (!SkillArchiveDigest.safeParse(digest).success) return undefined;
      try {
        return await readFile(join(folder(namespace), digest));
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
      // No such file: the archive is absent only if the storage is there.
      await stat(root).catch((error: unknown) => {
        throw hasCode(error, "ENOENT") ? missingRoot() : error;
      });
      return undefined;
    },
  };
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
