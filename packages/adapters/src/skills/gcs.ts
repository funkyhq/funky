// The SkillArchives port over a Google Cloud Storage bucket: one object
// per archive, named
//
//   <SHA-256 of the namespace>/<the archive's digest>
//
// which is the directory adapter's layout, for the reasons given there:
// a namespace is any string, and its hash is always a safe name.
//
// The api and the worker call the bucket directly, over the storage JSON
// API with fetch. Nothing is mounted, so a bucket that cannot be reached
// fails the one request that needed it and nothing else.
//
// What the port's promises rest on here:
// - Whole or absent: the storage service makes an object visible only
//   once all of its bytes are stored. A writer that dies leaves nothing.
// - Idempotent: an upload is create-only (ifGenerationMatch=0). The
//   name is the digest of the bytes, so when the object is already
//   there it already holds these bytes, and the storage's refusal (412)
//   is success. Because nothing is ever overwritten, the writer needs
//   permission to create objects and no other: it cannot read, replace
//   or delete an archive.
// - Absent is not unreachable: the storage answers 404 both for an
//   object that is not there and for a bucket that is not there. Only
//   the first is "no such archive", so a 404 is settled by asking for
//   the bucket's listing: an answer means the archive is absent, another
//   404 means the bucket is, and that rejects.
//
// Permissions, as IAM roles on the bucket: the writer (the api) needs
// roles/storage.objectCreator; the reader (the worker) needs
// roles/storage.objectViewer, which covers reading an object and the
// listing above.
//
// Nothing is retried here. A failed put fails the upload, which the
// uploader sends again; a failed get fails the sandbox's setup, which
// the driver retries.

import { createHash } from "node:crypto";
import type { SkillArchives } from "@funky/agent";
import { SkillArchiveDigest } from "@funky/core";

export interface GcsSkillArchivesOptions {
  /** The bucket archives are kept in. It must already exist. */
  bucket: string;
  /** An OAuth access token for each request. Default: the token of the
   *  service account the process runs as, from the metadata server,
   *  which is there on Cloud Run, GCE and GKE and nowhere else. */
  accessToken?: () => Promise<string>;
  /** The storage API's origin. Default https://storage.googleapis.com;
   *  an emulator's in tests. */
  baseUrl?: string;
  /** How long one request may take before it counts as failed. Default
   *  60s: an archive is at most tens of MiB. */
  timeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injected clock for the default access token's expiry. */
  now?: () => number;
}

export function createGcsSkillArchives(options: GcsSkillArchivesOptions): SkillArchives {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const accessToken = options.accessToken ?? metadataAccessToken(doFetch, options.now ?? Date.now);
  const base = (options.baseUrl ?? "https://storage.googleapis.com").replace(/\/+$/, "");
  const bucket = encodeURIComponent(options.bucket);
  // An object's name is one path segment to the API, its slash encoded.
  const objectName = (namespace: string, digest: string) =>
    encodeURIComponent(`${sha256(namespace)}/${digest}`);

  const request = async (url: string, init: RequestInit = {}) =>
    doFetch(url, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${await accessToken()}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

  /** Why a request failed, with the start of what the storage said. */
  const failure = async (what: string, response: Response) => {
    const said = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    return new Error(
      `skill archives: the bucket ${options.bucket} answered ${response.status} to ${what}` +
        (said ? `: ${said}` : ""),
    );
  };
  const missingBucket = () =>
    new Error(`skill archives: the bucket ${options.bucket} does not exist`);

  return {
    async put(namespace, archive) {
      const digest = sha256(archive);
      const response = await request(
        `${base}/upload/storage/v1/b/${bucket}/o?uploadType=media&ifGenerationMatch=0` +
          `&name=${objectName(namespace, digest)}`,
        {
          method: "POST",
          // Opaque bytes: a type the storage would treat as compressed
          // text could come back decoded.
          headers: { "content-type": "application/octet-stream" },
          body: archive as Uint8Array<ArrayBuffer>,
        },
      );
      // 412: the object is there, so these bytes are already stored.
      if (response.ok || response.status === 412) {
        await discard(response);
        return digest;
      }
      throw response.status === 404 ? missingBucket() : await failure("an upload", response);
    },

    async get({ namespace, digest }) {
      // Not a digest, so not an archive — and never part of a URL.
      if (!SkillArchiveDigest.safeParse(digest).success) return undefined;
      const response = await request(
        `${base}/storage/v1/b/${bucket}/o/${objectName(namespace, digest)}?alt=media`,
      );
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      if (response.status !== 404) throw await failure("a download", response);
      await discard(response);

      // No such object, or no such bucket: the archive is absent only if
      // the bucket is there.
      const listing = await request(`${base}/storage/v1/b/${bucket}/o?maxResults=1&fields=kind`);
      if (listing.ok) {
        await discard(listing);
        return undefined;
      }
      throw listing.status === 404 ? missingBucket() : await failure("a listing", listing);
    },
  };
}

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
/** A token is replaced this long before it expires, so one handed out
 *  is still good when its request arrives. */
const REFRESH_MARGIN_MS = 60 * 1000;

/** The access token of the service account the process runs as, kept
 *  until shortly before it expires. Concurrent callers share one fetch. */
function metadataAccessToken(
  doFetch: typeof globalThis.fetch,
  now: () => number,
): () => Promise<string> {
  let token: string | undefined;
  let expiresAt = 0;
  let fetching: Promise<string> | undefined;

  const fetchToken = async () => {
    let response: Response;
    try {
      response = await doFetch(METADATA_TOKEN_URL, {
        headers: { "metadata-flavor": "Google" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new Error(
        "skill archives: no access token, the metadata server cannot be reached " +
          "(a bucket is for a process running as a Google service account: Cloud Run, GCE, GKE)",
        { cause: error },
      );
    }
    if (!response.ok) {
      await discard(response);
      throw new Error(
        `skill archives: no access token, the metadata server answered ${response.status}`,
      );
    }
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || typeof body.expires_in !== "number") {
      throw new Error("skill archives: no access token in the metadata server's answer");
    }
    token = body.access_token;
    expiresAt = now() + body.expires_in * 1000;
    return token;
  };

  return async () => {
    if (token !== undefined && now() < expiresAt - REFRESH_MARGIN_MS) return token;
    fetching ??= fetchToken().finally(() => (fetching = undefined));
    return fetching;
  };
}

/** Read an answer nobody needs to its end. These are a few hundred
 *  bytes, and reading them is what lets the next request use the same
 *  connection: an answer dropped unread takes its connection with it,
 *  and the next request pays for a new one. */
async function discard(response: Response): Promise<void> {
  await response.arrayBuffer().catch(() => {});
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
