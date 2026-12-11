/**
 * The pull-request screenshot store (./pr-shots.ts): what a container may
 * upload, and that the key and the URL handed back are the Worker's choice.
 */

import { describe, expect, it } from "vitest";
import { MAX_PR_SHOT_BYTES, prShotsPublicUrl, prShotsRequest } from "./pr-shots";

const PUBLIC = "https://pr-shots.example.com";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const HTML = new TextEncoder().encode("<html><script>alert(1)</script></html>");

class FakeBucket {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  async put(key: string, bytes: Uint8Array, options?: { httpMetadata?: { contentType?: string } }) {
    this.objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType });
    return { key };
  }
}

function put(path: string, body: Uint8Array, length = body.length): Request {
  return new Request(`http://pr-shots.internal${path}`, {
    method: "PUT",
    body,
    headers: { "content-length": String(length) },
  });
}

async function upload(path: string, body: Uint8Array, bucket = new FakeBucket()) {
  const response = await prShotsRequest(put(path, body), bucket as unknown as R2Bucket, PUBLIC);
  return { response, bucket };
}

describe("prShotsRequest", () => {
  it("keeps an image under a random prefix and answers with its public URL", async () => {
    const { response, bucket } = await upload("/after-wide.png", PNG);
    expect(response.status).toBe(201);
    const { url } = (await response.json()) as { url: string };
    expect(url).toMatch(/^https:\/\/pr-shots\.example\.com\/[0-9a-f]{32}\/after-wide\.png$/);
    const key = url.slice(PUBLIC.length + 1);
    expect(bucket.objects.get(key)?.contentType).toBe("image/png");
    expect([...bucket.objects.get(key)!.bytes]).toEqual([...PNG]);
  });

  it("never reuses a key, so one upload can't replace another", async () => {
    const bucket = new FakeBucket();
    await upload("/after-wide.png", PNG, bucket);
    await upload("/after-wide.png", PNG, bucket);
    expect(bucket.objects.size).toBe(2);
  });

  it("takes the content type from the extension", async () => {
    const { response, bucket } = await upload("/before.jpg", JPEG);
    expect(response.status).toBe(201);
    expect([...bucket.objects.values()][0].contentType).toBe("image/jpeg");
  });

  it("refuses a file whose bytes aren't the image its name claims", async () => {
    const { response, bucket } = await upload("/page.png", HTML);
    expect(response.status).toBe(415);
    expect(bucket.objects.size).toBe(0);
  });

  it("refuses names that aren't plain image file names", async () => {
    for (const path of ["/index.html", "/a/b.png", "/a%2Fb.png", "/.png", "/x.svg"]) {
      const { response } = await upload(path, PNG);
      expect(response.status, path).toBe(404);
    }
  });

  it("refuses anything over the cap before reading it", async () => {
    const request = put("/big.png", PNG, MAX_PR_SHOT_BYTES + 1);
    const response = await prShotsRequest(request, new FakeBucket() as unknown as R2Bucket, PUBLIC);
    expect(response.status).toBe(413);
  });

  it("only accepts PUT", async () => {
    const request = new Request("http://pr-shots.internal/x.png");
    const response = await prShotsRequest(request, new FakeBucket() as unknown as R2Bucket, PUBLIC);
    expect(response.status).toBe(405);
  });

  it("is off without a binding or a usable public URL", async () => {
    expect((await prShotsRequest(put("/x.png", PNG), undefined, PUBLIC)).status).toBe(503);
    const bucket = new FakeBucket() as unknown as R2Bucket;
    expect((await prShotsRequest(put("/x.png", PNG), bucket, undefined)).status).toBe(503);
    expect((await prShotsRequest(put("/x.png", PNG), bucket, "http://insecure.example.com")).status).toBe(503);
  });
});

describe("prShotsPublicUrl", () => {
  it("accepts an https origin and drops a trailing slash", () => {
    expect(prShotsPublicUrl("https://pr-shots.example.com/")).toBe("https://pr-shots.example.com");
  });
  it("rejects anything else", () => {
    for (const value of [undefined, "", "not a url", "http://x.example.com", "https://x.example.com/?a=1"]) {
      expect(prShotsPublicUrl(value)).toBeNull();
    }
  });
});
