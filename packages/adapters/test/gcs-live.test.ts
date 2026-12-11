// The GCS adapter against a real storage API: the conformance suite,
// where gcs-skill-archives.test.ts runs it against a stand-in. Runs only
// when GCS_LIVE_BUCKET names a bucket, which must exist:
//
//   GCS_LIVE_BUCKET=my-scratch-bucket \
//   GCS_LIVE_TOKEN=$(gcloud auth print-access-token) \
//     pnpm --filter @funky/adapters test gcs-live
//
// The token must be allowed to create, read, list and delete the bucket's
// objects. GCS_LIVE_BASE_URL points the run at an emulator instead, which
// takes any token:
//
//   docker run --rm -p 4443:4443 fsouza/fake-gcs-server -scheme http
//   curl -X POST localhost:4443/storage/v1/b -H 'content-type: application/json' \
//     -d '{"name":"scratch"}'
//   GCS_LIVE_BUCKET=scratch GCS_LIVE_BASE_URL=http://localhost:4443 \
//     pnpm --filter @funky/adapters test gcs-live
//
// Every object the run uploads is deleted at the end. Against the real
// service the run sends about 600 requests one after another and
// downloads about 200 MiB: two to four minutes from a laptop.

import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createGcsSkillArchives } from "../src/skills/gcs";
import { describeSkillArchivesConformance } from "./skill-archives-conformance";

const bucket = process.env.GCS_LIVE_BUCKET;

if (!bucket) {
  describe.skip("gcs skill archives (live)", () => {
    it("skipped — set GCS_LIVE_BUCKET to run", () => {});
  });
} else {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
  const baseUrl = process.env.GCS_LIVE_BASE_URL || "https://storage.googleapis.com";
  const token = process.env.GCS_LIVE_TOKEN || "emulator";
  if (!process.env.GCS_LIVE_TOKEN && !process.env.GCS_LIVE_BASE_URL) {
    throw new Error("GCS_LIVE_TOKEN must be set with GCS_LIVE_BUCKET, unless GCS_LIVE_BASE_URL is");
  }

  /** The names of the objects this run uploaded, to delete at the end. */
  const uploaded = new Set<string>();
  const recording: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.startsWith("/upload/") && url.searchParams.get("name");
    if (name) uploaded.add(name);
    return fetch(input, init);
  };
  const over = (name: string) =>
    createGcsSkillArchives({
      bucket: name,
      baseUrl,
      fetch: recording,
      accessToken: async () => token,
    });

  describeSkillArchivesConformance("gcs (live)", async () => over(bucket));

  describe("gcs skill archives (live)", () => {
    const archive = new TextEncoder().encode(`a skill ${randomUUID()}`);
    const digest = createHash("sha256").update(archive).digest("hex");

    it("puts an archive that is already there, and leaves it as it was", async () => {
      const archives = over(bucket);
      await expect(archives.put("default", archive)).resolves.toBe(digest);
      await expect(archives.put("default", archive)).resolves.toBe(digest);
      const got = await archives.get({ namespace: "default", digest });
      expect(got && Buffer.from(got).equals(Buffer.from(archive))).toBe(true);
    });

    it("rejects both calls for a bucket that does not exist", async () => {
      // A name nobody has: bucket names are global.
      const archives = over(`funky-live-${randomUUID()}`);
      await expect(archives.put("default", archive)).rejects.toThrow("does not exist");
      await expect(archives.get({ namespace: "default", digest })).rejects.toThrow(
        "does not exist",
      );
    });
  });

  afterAll(async () => {
    const left: string[] = [];
    for (const name of uploaded) {
      const response = await fetch(
        `${baseUrl}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
      );
      await response.arrayBuffer();
      if (!response.ok) left.push(`${name} (${response.status})`);
    }
    expect(left, "objects this run could not delete").toEqual([]);
  });
}
