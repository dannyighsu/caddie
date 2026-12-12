/**
 * A lane's saved disk state, served to its own container from R2 (MAT-194).
 *
 * A container's disk dies when it sleeps. The runner saves the parts worth
 * keeping (the checkout with its node_modules, and `dev-env`'s state) as one
 * zstd tarball at the end of each turn, and restores it on the next cold
 * start. See harness/src/executor/lane-state.ts for the container side and
 * docs/EXECUTORS.md § Resume for when a restored checkout is used.
 *
 *   GET    /state                              the lane's archive, or 404
 *   POST   /state/uploads                      -> {uploadId}   start replacing it
 *   PUT    /state/uploads/<uploadId>/<n>       one part, with its content-length
 *                                              -> {partNumber, etag}
 *   POST   /state/uploads/<uploadId>/complete  {parts: [{partNumber, etag}]}
 *                                              -> 201 {size}
 *   DELETE /state/uploads/<uploadId>          abandon an upload
 *
 * And one route that is not the container's: the orchestrator discards a lane's
 * state when its coding session closes (`DELETE /lane/saved-state` in
 * ./index.ts, with the orchestrator's bearer token), by `discardLaneState`
 * below.
 *
 * **Keyed by the asking container, never by the request.** The lane is the
 * Durable Object id the outbound interception reports (`containerId`), so a
 * container can only ever read or replace its own lane's state. Unlike the
 * dev-env snapshot cache, this holds a session's whole working tree, which is
 * exactly the thing two conversations must never share.
 *
 * **Multipart, because the archive is large.** A checkout with its
 * node_modules is hundreds of megabytes compressed, beyond what one request
 * body should be trusted to carry. Each part streams to R2 at the length the
 * request declares, so nothing is held in the Worker's memory, and the object
 * only changes when an upload completes: a save that dies halfway leaves the
 * previous archive in place rather than half of a new one.
 *
 * **Retention.** A lane's archive is deleted when its session closes: the
 * orchestrator calls `discardLaneState` once the session's channel is archived.
 * That leaves a *closed marker* beside where the archive was (`laneClosedKey`),
 * because the closing turn's own end-of-turn save runs *after* its answer is
 * delivered — which is when the close happens — and would otherwise put the
 * archive straight back. With the marker present every save step is refused
 * with a 410 (the runner then aborts its upload), and an upload that completes
 * in the instant between the check and the delete is deleted again on
 * completion, so no interleaving leaves an archive behind. Everything else —
 * sessions that never close (thread sessions), a discard that failed, the
 * markers themselves — falls to the bucket's lifecycle rule, about three days
 * after the last write under `lanes/` (wrangler.toml).
 *
 * An install with no `LANE_STATE` binding answers 503, which the runner treats
 * as "nothing saved, nothing to restore".
 */

/** Where a lane's archive lives in the bucket. One object per lane, replaced on every save. */
export function laneStateKey(laneId: string): string {
  return `lanes/${laneId}.tar.zst`;
}

/**
 * The marker a closed lane leaves: present means "this session is over, save
 * nothing more for it". Under `lanes/` so the lifecycle rule removes it too.
 */
export function laneClosedKey(laneId: string): string {
  return `lanes/${laneId}.closed`;
}

/** A ceiling on one part. The runner sends 64 MiB; this leaves room. */
export const MAX_LANE_STATE_PART_BYTES = 100 * 1024 * 1024;

/** A Durable Object id, as `ctx.containerId` gives it: 64 hex characters. */
const LANE_ID_PATTERN = /^[0-9a-f]{64}$/;

export async function laneStateRequest(
  request: Request,
  bucket: R2Bucket | undefined,
  laneId: string
): Promise<Response> {
  if (!bucket) return new Response("no LANE_STATE binding on this Worker\n", { status: 503 });
  if (!LANE_ID_PATTERN.test(laneId)) return new Response("not a lane\n", { status: 400 });
  const key = laneStateKey(laneId);
  const path = new URL(request.url).pathname;
  const closed = async () => (await bucket.head(laneClosedKey(laneId))) !== null;

  if (path === "/state") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    if (await closed()) return new Response("this lane's session is closed\n", { status: 404 });
    const object = await bucket.get(key);
    if (!object) return new Response("nothing saved for this lane\n", { status: 404 });
    return new Response(object.body, {
      headers: {
        "content-length": String(object.size),
        "content-type": "application/zstd",
        "last-modified": object.uploaded.toUTCString(),
      },
    });
  }

  if (path === "/state/uploads") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (await closed()) return gone();
    const upload = await bucket.createMultipartUpload(key, {
      httpMetadata: { contentType: "application/zstd" },
    });
    return Response.json({ uploadId: upload.uploadId });
  }

  const match = /^\/state\/uploads\/([^/]+)(?:\/(\d+|complete))?$/.exec(path);
  if (!match) return new Response("not found\n", { status: 404 });
  // The key is ours, so an upload id can only ever resume an upload of this
  // lane's object: R2 refuses an id that belongs to another key.
  const upload = bucket.resumeMultipartUpload(key, decodeURIComponent(match[1]));
  const step = match[2];

  if (step === undefined) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    await upload.abort().catch(() => undefined);
    return new Response(null, { status: 204 });
  }

  if (step === "complete") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const body = (await request.json().catch(() => null)) as { parts?: unknown } | null;
    const parts = body?.parts;
    if (
      !Array.isArray(parts) ||
      parts.length === 0 ||
      !parts.every(
        (p) =>
          p !== null &&
          typeof p === "object" &&
          Number.isSafeInteger((p as R2UploadedPart).partNumber) &&
          typeof (p as R2UploadedPart).etag === "string"
      )
    ) {
      return new Response("complete needs {parts: [{partNumber, etag}]}\n", { status: 400 });
    }
    if (await closed()) {
      await upload.abort().catch(() => undefined);
      return gone();
    }
    const object = await upload.complete(parts as R2UploadedPart[]);
    // Checked again after the write: a discard that landed between the check
    // above and the completion has already deleted the old archive and must
    // not find a new one left behind it.
    if (await closed()) {
      await bucket.delete(key);
      return gone();
    }
    return Response.json({ size: object.size }, { status: 201 });
  }

  if (request.method !== "PUT") return methodNotAllowed("PUT");
  if (await closed()) return gone();
  const partNumber = Number(step);
  if (partNumber < 1 || partNumber > 10_000) {
    return new Response("a part number is from 1 to 10000\n", { status: 400 });
  }
  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(length) || length <= 0) {
    return new Response("a part needs a body and its content-length\n", { status: 411 });
  }
  if (length > MAX_LANE_STATE_PART_BYTES) {
    return new Response(`over the ${MAX_LANE_STATE_PART_BYTES}-byte part cap\n`, { status: 413 });
  }
  const { readable, writable } = new FixedLengthStream(length);
  const [, part] = await Promise.all([request.body.pipeTo(writable), upload.uploadPart(partNumber, readable)]);
  return Response.json({ partNumber: part.partNumber, etag: part.etag });
}

/**
 * Discard a lane's saved state because its session has closed: leave the closed
 * marker first, then delete the archive. The order is what makes it safe
 * against a save in flight — see the header. Idempotent; answers whether there
 * was an archive to delete.
 *
 * An in-flight multipart upload can't be listed from a Worker binding, so it
 * isn't aborted here directly: its next part or its completion meets the
 * marker and is refused, and the runner aborts it (harness lane-state
 * `upload`). One the runner never gets back to is cleaned up by R2's own
 * abort of incomplete multipart uploads.
 */
export async function discardLaneState(bucket: R2Bucket | undefined, laneId: string): Promise<Response> {
  if (!bucket) return new Response("no LANE_STATE binding on this Worker\n", { status: 503 });
  if (!LANE_ID_PATTERN.test(laneId)) return new Response("not a lane\n", { status: 400 });
  await bucket.put(laneClosedKey(laneId), new Date().toISOString(), {
    httpMetadata: { contentType: "text/plain" },
  });
  const key = laneStateKey(laneId);
  const existed = (await bucket.head(key)) !== null;
  await bucket.delete(key);
  return Response.json({ deleted: existed });
}

function gone(): Response {
  return new Response("this lane's session is closed; nothing more is saved for it\n", { status: 410 });
}

function methodNotAllowed(allow: string): Response {
  return new Response("method not allowed\n", { status: 405, headers: { allow } });
}
