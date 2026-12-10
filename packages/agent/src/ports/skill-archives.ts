// The SkillArchives port
//
// Where the files of a namespace's skills live. A skill is uploaded as
// one archive, and that archive is too big, and read too rarely, to ride
// in the Store: what a skill is (its name, its description, its
// versions) is a row there, and the row points here by digest.
//
// Two callers, two halves: the api puts an archive when a skill is
// uploaded, then records the digest in the skill's row; the worker gets
// it when it creates a sandbox for a session that uses the skill. The
// order on the write side is what makes two stores safe without a
// transaction across them: the archive first, the row second, so a row
// never points at an archive that isn't there. An upload that dies in
// between leaves an archive no row points at, which costs its bytes and
// nothing else.
//
// Contract for implementations:
// - An archive is opaque bytes, kept verbatim: what get resolves is
//   byte for byte what put was handed. What the bytes are (a gzipped tar
//   of the skill's folder) is the callers' business.
// - Addressing is by namespace and digest (SkillArchiveRef), and the
//   digest is the SHA-256 of the bytes in lowercase hex
//   (core/skills.ts). put computes it; a caller never supplies one, so
//   holding a digest proves nothing, and get is only ever asked for
//   digests that put returned to the same namespace.
// - The namespace is part of the address, not a filter, and is matched
//   exactly, case included. An archive put under another namespace is
//   unknown — exactly like one never put — even when its bytes, and so
//   its digest, are the same. Two namespaces are two namespaces
//   whatever their names look like: no name may reach another's
//   archives, or anything outside the adapter's own storage.
// - put is idempotent: the same bytes give the same digest, and putting
//   them again, at the same moment included, succeeds and leaves one
//   archive.
// - put resolves only once the whole archive is stored. A get never
//   resolves part of an archive: it is all of what was put, or
//   undefined.
// - get resolves undefined only when the archive is definitively not
//   there: never put in this namespace, or the digest is not a digest.
//   A storage that cannot be reached MUST reject instead — callers act
//   on undefined as final.
// - There is no delete. A session keeps the skill versions it started
//   with, and needs their archives again whenever its sandbox is
//   created anew, so an archive outlives every edit to its skill.

import type { SkillArchiveDigest } from "@funky/core";

export interface SkillArchives {
  /** Keep the archive under the namespace. Resolves its digest once the
   *  whole of it is stored. */
  put(namespace: string, archive: Uint8Array): Promise<SkillArchiveDigest>;
  /** The archive, or undefined when the namespace has none with this
   *  digest. */
  get(ref: SkillArchiveRef): Promise<Uint8Array | undefined>;
}

/** A namespace-scoped archive address. */
export interface SkillArchiveRef {
  namespace: string;
  digest: SkillArchiveDigest;
}
