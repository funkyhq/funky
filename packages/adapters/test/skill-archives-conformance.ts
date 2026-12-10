// The SkillArchives conformance suite — the port's contract as executable
// tests, written against the interface via a factory. Every adapter runs
// this identical suite; what it pins is contract, what it doesn't pin is
// implementation freedom.
//
// The port has no delete, so the suite cannot clean up after itself: the
// factory hands each test storage of its own, and whoever made it throws
// it away.

import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { SkillArchives } from "@funky/agent";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (archive: Uint8Array) => createHash("sha256").update(archive).digest("hex");
/** A got archive as plain bytes, whatever Uint8Array subclass came back. */
const plain = (archive: Uint8Array | undefined) => archive && Uint8Array.from(archive);

export function describeSkillArchivesConformance(
  name: string,
  makeArchives: () => Promise<SkillArchives>,
): void {
  describe(`SkillArchives conformance: ${name}`, () => {
    let archives: SkillArchives;
    let ns: string;

    beforeEach(async () => {
      archives = await makeArchives();
      ns = `conformance-${randomUUID()}`;
    });

    it("files an archive under the SHA-256 of its bytes, and gets it back", async () => {
      const archive = bytes("a skill");
      const digest = await archives.put(ns, archive);

      expect(digest).toBe(sha256(archive));
      expect(plain(await archives.get({ namespace: ns, digest }))).toEqual(archive);
    });

    it("keeps bytes verbatim: every byte value, an empty archive, a large one", async () => {
      const everyByte = Uint8Array.from({ length: 256 }, (_, i) => i);
      const empty = new Uint8Array();
      const large = Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, i) => (i * 31) % 251);

      for (const archive of [everyByte, empty, large]) {
        const digest = await archives.put(ns, archive);
        expect(digest).toBe(sha256(archive));
        const got = await archives.get({ namespace: ns, digest });
        expect(got && Buffer.compare(got, archive)).toBe(0);
      }
    });

    it("resolves undefined for a digest nothing was put under", async () => {
      await archives.put(ns, bytes("a skill"));

      await expect(
        archives.get({ namespace: ns, digest: sha256(bytes("another skill")) }),
      ).resolves.toBeUndefined();
    });

    it("resolves undefined for a digest that is not one", async () => {
      const digest = await archives.put(ns, bytes("a skill"));

      for (const notADigest of [
        "",
        ".",
        "..",
        `../${digest}`,
        `./${digest}`,
        `${digest}/`,
        `${digest}\0`,
        digest.toUpperCase(),
        digest.slice(1),
        `${digest}0`,
      ]) {
        await expect(archives.get({ namespace: ns, digest: notADigest })).resolves.toBeUndefined();
      }
    });

    it("treats an archive put under another namespace as unknown", async () => {
      const other = `conformance-${randomUUID()}`;
      const digest = await archives.put(ns, bytes("a skill"));

      await expect(archives.get({ namespace: other, digest })).resolves.toBeUndefined();
      expect(plain(await archives.get({ namespace: ns, digest }))).toEqual(bytes("a skill"));
    });

    it("keeps the same bytes in two namespaces as two archives", async () => {
      const other = `conformance-${randomUUID()}`;
      const archive = bytes("a skill");

      expect(await archives.put(other, archive)).toBe(await archives.put(ns, archive));
      expect(plain(await archives.get({ namespace: ns, digest: sha256(archive) }))).toEqual(
        archive,
      );
      expect(plain(await archives.get({ namespace: other, digest: sha256(archive) }))).toEqual(
        archive,
      );
    });

    it("keeps namespaces apart whatever their names look like", async () => {
      // Names a storage could fold together or walk out of: path
      // segments, separators, an encoded separator, a case change, edge
      // whitespace, and one longer than a file name may be.
      const namespaces = [
        ns,
        ns.toUpperCase(),
        `${ns}/`,
        `${ns}/..`,
        `${ns}/a`,
        `${ns}%2Fa`,
        `${ns}\\a`,
        `${ns}.`,
        `${ns} `,
        `../${ns}`,
        `/${ns}`,
        `${ns}-${"x".repeat(300)}`,
        ".",
        "..",
      ];
      const digests = new Map<string, string>();
      for (const namespace of namespaces) {
        digests.set(namespace, await archives.put(namespace, bytes(`the skill of ${namespace}`)));
      }

      for (const reader of namespaces) {
        for (const [owner, digest] of digests) {
          const got = plain(await archives.get({ namespace: reader, digest }));
          expect(got).toEqual(reader === owner ? bytes(`the skill of ${owner}`) : undefined);
        }
      }
    });

    it("puts the same bytes again, and at the same moment, as one archive", async () => {
      const archive = Uint8Array.from({ length: 256 * 1024 }, (_, i) => i % 256);

      const first = await archives.put(ns, archive);
      expect(await archives.put(ns, archive)).toBe(first);

      const atOnce = await Promise.all(Array.from({ length: 8 }, () => archives.put(ns, archive)));
      expect(new Set(atOnce)).toEqual(new Set([first]));
      const got = await archives.get({ namespace: ns, digest: first });
      expect(got && Buffer.compare(got, archive)).toBe(0);
    });

    it("never resolves part of an archive while it is being put", async () => {
      // Readers race one writer for an archive not yet there: each sees
      // all of it or none of it.
      const archive = Uint8Array.from({ length: 4 * 1024 * 1024 }, (_, i) => (i * 7) % 256);
      const digest = sha256(archive);

      const writing = archives.put(ns, archive);
      const seen: (Uint8Array | undefined)[] = [];
      for (let i = 0; i < 50; i++) seen.push(await archives.get({ namespace: ns, digest }));
      await writing;

      for (const got of seen) {
        if (got !== undefined) expect(Buffer.compare(got, archive)).toBe(0);
      }
      const after = await archives.get({ namespace: ns, digest });
      expect(after && Buffer.compare(after, archive)).toBe(0);
    });
  });
}
