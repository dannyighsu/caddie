/**
 * The lane-state store (./lane-state.ts) against an in-memory stand-in for R2's
 * multipart API: what a container may read and replace, and — the property
 * that matters — that it is only ever its own lane's archive.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { discardLaneState, laneClosedKey, laneStateKey, laneStateRequest } from "./lane-state";

const LANE_A = "a".repeat(64);
const LANE_B = "b".repeat(64);

beforeAll(() => {
  // Workers-only; Node's TransformStream is enough to stand in for it here.
  (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream ??= class extends TransformStream {
    constructor(_length: number) {
      super();
    }
  };
});

class FakeBucket {
  objects = new Map<string, Uint8Array>();
  uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  private next = 0;

  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.length } : null;
  }

  async put(key: string, value: string) {
    this.objects.set(key, new TextEncoder().encode(value));
    return { size: value.length };
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { body: new Blob([bytes]).stream(), size: bytes.length, uploaded: new Date(0) };
  }

  async createMultipartUpload(key: string) {
    const uploadId = `upload-${++this.next}`;
    this.uploads.set(uploadId, { key, parts: new Map() });
    return { uploadId };
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    const upload = () => {
      const u = this.uploads.get(uploadId);
      // R2 refuses an upload id that belongs to another key.
      if (!u || u.key !== key) throw new Error("NoSuchUpload");
      return u;
    };
    return {
      uploadPart: async (partNumber: number, body: ReadableStream) => {
        const u = upload();
        u.parts.set(partNumber, new Uint8Array(await new Response(body).arrayBuffer()));
        return { partNumber, etag: `etag-${partNumber}` };
      },
      complete: async (parts: { partNumber: number; etag: string }[]) => {
        const u = upload();
        const chunks = parts.map((p) => u.parts.get(p.partNumber)!);
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.length;
        }
        this.objects.set(key, bytes);
        this.uploads.delete(uploadId);
        return { size: bytes.length };
      },
      abort: async () => {
        upload();
        this.uploads.delete(uploadId);
      },
    };
  }
}

function call(bucket: FakeBucket | undefined, lane: string, method: string, path: string, body?: BodyInit) {
  const headers: Record<string, string> = {};
  if (typeof body === "string") headers["content-length"] = String(new TextEncoder().encode(body).length);
  const request = new Request(`http://lane-state.internal${path}`, { method, body, headers });
  return laneStateRequest(request, bucket as unknown as R2Bucket, lane);
}

async function save(bucket: FakeBucket, lane: string, chunks: string[]) {
  const started = await call(bucket, lane, "POST", "/state/uploads");
  const { uploadId } = (await started.json()) as { uploadId: string };
  const parts = [];
  for (const [i, chunk] of chunks.entries()) {
    const res = await call(bucket, lane, "PUT", `/state/uploads/${uploadId}/${i + 1}`, chunk);
    expect(res.status).toBe(200);
    parts.push(await res.json());
  }
  return call(bucket, lane, "POST", `/state/uploads/${uploadId}/complete`, JSON.stringify({ parts }));
}

describe("lane state", () => {
  it("is a 503 on an install without the binding, so the runner falls back", async () => {
    const res = await call(undefined, LANE_A, "GET", "/state");
    expect(res.status).toBe(503);
  });

  it("is a 404 for a lane that has saved nothing", async () => {
    const res = await call(new FakeBucket(), LANE_A, "GET", "/state");
    expect(res.status).toBe(404);
  });

  it("saves in parts and serves the archive back whole, under the lane's own key", async () => {
    const bucket = new FakeBucket();
    const done = await save(bucket, LANE_A, ["hello, ", "lane"]);
    expect(done.status).toBe(201);
    expect(await done.json()).toEqual({ size: 11 });
    expect([...bucket.objects.keys()]).toEqual([laneStateKey(LANE_A)]);

    const res = await call(bucket, LANE_A, "GET", "/state");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("11");
    expect(await res.text()).toBe("hello, lane");
  });

  it("never reaches another lane's archive or upload", async () => {
    const bucket = new FakeBucket();
    await save(bucket, LANE_A, ["lane a's work"]);
    expect((await call(bucket, LANE_B, "GET", "/state")).status).toBe(404);

    // An upload id is no use to another lane: it resumes against the asker's key.
    const started = await call(bucket, LANE_A, "POST", "/state/uploads");
    const { uploadId } = (await started.json()) as { uploadId: string };
    await expect(call(bucket, LANE_B, "PUT", `/state/uploads/${uploadId}/1`, "overwrite")).rejects.toThrow(
      /NoSuchUpload/
    );
    expect(await (await call(bucket, LANE_A, "GET", "/state")).text()).toBe("lane a's work");
  });

  it("leaves the previous archive in place until an upload completes", async () => {
    const bucket = new FakeBucket();
    await save(bucket, LANE_A, ["old"]);
    const started = await call(bucket, LANE_A, "POST", "/state/uploads");
    const { uploadId } = (await started.json()) as { uploadId: string };
    await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/1`, "new, half-sent");
    expect(await (await call(bucket, LANE_A, "GET", "/state")).text()).toBe("old");
    expect((await call(bucket, LANE_A, "DELETE", `/state/uploads/${uploadId}`)).status).toBe(204);
    expect(bucket.uploads.size).toBe(0);
  });

  it("refuses a part without a length, a bad part number, and a malformed complete", async () => {
    const bucket = new FakeBucket();
    const { uploadId } = (await (await call(bucket, LANE_A, "POST", "/state/uploads")).json()) as {
      uploadId: string;
    };
    const noLength = new Request(`http://lane-state.internal/state/uploads/${uploadId}/1`, {
      method: "PUT",
      body: new Blob(["x"]).stream(),
      duplex: "half",
    } as RequestInit);
    expect((await laneStateRequest(noLength, bucket as unknown as R2Bucket, LANE_A)).status).toBe(411);
    expect((await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/0`, "x")).status).toBe(400);
    expect((await call(bucket, LANE_A, "POST", `/state/uploads/${uploadId}/complete`, "{}")).status).toBe(400);
  });

  it("refuses a lane id that isn't a Durable Object id", async () => {
    expect((await call(new FakeBucket(), "../snapshots/x", "GET", "/state")).status).toBe(400);
  });

  it("answers only the routes it has", async () => {
    const bucket = new FakeBucket();
    expect((await call(bucket, LANE_A, "PUT", "/state", "x")).status).toBe(405);
    expect((await call(bucket, LANE_A, "GET", "/elsewhere")).status).toBe(404);
  });
});

describe("discarding a closed session's lane state", () => {
  const discard = (bucket: FakeBucket | undefined, lane: string) =>
    discardLaneState(bucket as unknown as R2Bucket, lane);

  it("deletes the lane's archive, leaves its closed marker, and touches no other lane", async () => {
    const bucket = new FakeBucket();
    await save(bucket, LANE_A, ["lane a's work"]);
    await save(bucket, LANE_B, ["lane b's work"]);

    const res = await discard(bucket, LANE_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(bucket.objects.has(laneStateKey(LANE_A))).toBe(false);
    expect(bucket.objects.has(laneClosedKey(LANE_A))).toBe(true);
    expect((await call(bucket, LANE_A, "GET", "/state")).status).toBe(404);
    expect(await (await call(bucket, LANE_B, "GET", "/state")).text()).toBe("lane b's work");
  });

  it("is idempotent, and says when there was nothing to delete", async () => {
    const bucket = new FakeBucket();
    expect(await (await discard(bucket, LANE_A)).json()).toEqual({ deleted: false });
    expect(await (await discard(bucket, LANE_A)).json()).toEqual({ deleted: false });
  });

  it("refuses every later save of a closed lane, so the closing turn's own save can't bring it back", async () => {
    const bucket = new FakeBucket();
    await discard(bucket, LANE_A);
    expect((await call(bucket, LANE_A, "POST", "/state/uploads")).status).toBe(410);
    expect(bucket.objects.has(laneStateKey(LANE_A))).toBe(false);
  });

  it("stops a save already in flight: its next part is refused and it can be aborted", async () => {
    const bucket = new FakeBucket();
    await save(bucket, LANE_A, ["old"]);
    const { uploadId } = (await (await call(bucket, LANE_A, "POST", "/state/uploads")).json()) as {
      uploadId: string;
    };
    expect((await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/1`, "part one")).status).toBe(200);

    await discard(bucket, LANE_A);
    expect((await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/2`, "part two")).status).toBe(410);
    expect((await call(bucket, LANE_A, "DELETE", `/state/uploads/${uploadId}`)).status).toBe(204);
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.objects.has(laneStateKey(LANE_A))).toBe(false);
  });

  it("refuses to complete an upload of a closed lane, and aborts it", async () => {
    const bucket = new FakeBucket();
    const { uploadId } = (await (await call(bucket, LANE_A, "POST", "/state/uploads")).json()) as {
      uploadId: string;
    };
    const part = await (await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/1`, "x")).json();
    await discard(bucket, LANE_A);
    const done = await call(
      bucket,
      LANE_A,
      "POST",
      `/state/uploads/${uploadId}/complete`,
      JSON.stringify({ parts: [part] })
    );
    expect(done.status).toBe(410);
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.objects.has(laneStateKey(LANE_A))).toBe(false);
  });

  it("deletes an upload that completes in the instant after the marker is checked", async () => {
    const bucket = new FakeBucket();
    const { uploadId } = (await (await call(bucket, LANE_A, "POST", "/state/uploads")).json()) as {
      uploadId: string;
    };
    const part = await (await call(bucket, LANE_A, "PUT", `/state/uploads/${uploadId}/1`, "x")).json();
    // The discard lands between the pre-completion check and R2's completion.
    const resume = bucket.resumeMultipartUpload.bind(bucket);
    bucket.resumeMultipartUpload = (key: string, id: string) => {
      const upload = resume(key, id);
      const complete = upload.complete;
      return {
        ...upload,
        complete: async (parts: { partNumber: number; etag: string }[]) => {
          await discard(bucket, LANE_A);
          return complete(parts);
        },
      };
    };
    const done = await call(
      bucket,
      LANE_A,
      "POST",
      `/state/uploads/${uploadId}/complete`,
      JSON.stringify({ parts: [part] })
    );
    expect(done.status).toBe(410);
    expect(bucket.objects.has(laneStateKey(LANE_A))).toBe(false);
  });

  it("is a 503 without the binding and a 400 for something that isn't a lane", async () => {
    expect((await discard(undefined, LANE_A)).status).toBe(503);
    expect((await discard(new FakeBucket(), "../snapshots/x")).status).toBe(400);
  });
});
