/**
 * Screenshots for pull requests, kept in R2 and served from a public URL.
 *
 * A cloud coding session that changes something visible puts a picture of it
 * in its pull request. `gh` cannot upload an image — GitHub's attachment
 * endpoint is the web UI's alone — and committing the PNGs to the task branch
 * is how they ended up merged into the repos they were showing. So the session
 * uploads them here instead and embeds the URL this answers with:
 *
 *   PUT /<name>.png   the image, with its content-length  -> 201 {url}
 *
 * **Public by URL, on purpose.** GitHub renders a markdown image by fetching it
 * anonymously through its camo proxy, so an image a reviewer can see inline is
 * one anybody holding the URL can fetch. That is the trade: a screenshot of a
 * private repo's UI is readable by whoever has its link. What keeps it from
 * being found is a random 128-bit prefix the Worker picks — the container never
 * chooses the key, so it can't overwrite or guess another image — and the
 * bucket's public domain does not list. Nothing here is a secret, but nothing
 * here should be one either: the cloud-coding-session skill tells sessions so.
 *
 * Reads are not served by this Worker. The bucket is connected to a public
 * custom domain (`PR_SHOTS_PUBLIC_URL`), which Cloudflare serves and caches
 * directly — containers/README.md has the one-time steps. An install with no
 * `PR_SHOTS` binding, or no public URL to hand back, answers 503.
 *
 * **Only images.** The content type comes from the extension and the first
 * bytes have to match it, so this can't be used to host a page that a browser
 * would render as HTML on the install's domain.
 */

/** GitHub's own ceiling on an image attachment. A full-page screenshot is well under it. */
export const MAX_PR_SHOT_BYTES = 10 * 1024 * 1024;

const TYPES: Record<string, { contentType: string; magic: (b: Uint8Array) => boolean }> = {
  png: { contentType: "image/png", magic: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { contentType: "image/jpeg", magic: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  jpeg: { contentType: "image/jpeg", magic: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  gif: { contentType: "image/gif", magic: (b) => startsWith(b, [0x47, 0x49, 0x46, 0x38]) },
  webp: {
    contentType: "image/webp",
    magic: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  },
};

/** What a session may call a shot: a plain file name, no directories. */
const NAME_PATTERN = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\.(png|jpe?g|gif|webp)$/i;

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, i) => bytes[i] === value);
}

/** The public origin images are served from, or null when it isn't a usable https origin. */
export function prShotsPublicUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** The random prefix a shot is kept under: 32 hex characters, 128 bits. */
export function newPrShotPrefix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function prShotsRequest(
  request: Request,
  bucket: R2Bucket | undefined,
  publicUrlSetting: string | undefined
): Promise<Response> {
  const publicUrl = prShotsPublicUrl(publicUrlSetting);
  if (!bucket) return new Response("no PR_SHOTS binding on this Worker\n", { status: 503 });
  if (!publicUrl) {
    return new Response("PR_SHOTS_PUBLIC_URL is unset or not an https origin on this Worker\n", { status: 503 });
  }
  if (request.method !== "PUT") {
    return new Response("method not allowed\n", { status: 405, headers: { allow: "PUT" } });
  }

  const match = NAME_PATTERN.exec(new URL(request.url).pathname);
  if (!match) {
    return new Response("PUT /<name>.png (or .jpg, .gif, .webp): a plain file name, no directories\n", {
      status: 404,
    });
  }
  const type = TYPES[match[2].toLowerCase()];

  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(length) || length <= 0) {
    return new Response("a screenshot needs a body and its content-length\n", { status: 411 });
  }
  if (length > MAX_PR_SHOT_BYTES) {
    return new Response(`over the ${MAX_PR_SHOT_BYTES}-byte cap\n`, { status: 413 });
  }
  // Small enough to hold, and holding it is what lets the bytes be checked.
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length !== length) return new Response("body length doesn't match content-length\n", { status: 400 });
  if (!type.magic(bytes)) {
    return new Response(`not a ${type.contentType} file, whatever its name says\n`, { status: 415 });
  }

  const key = `${newPrShotPrefix()}/${match[1]}.${match[2]}`;
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: type.contentType, cacheControl: "public, max-age=31536000, immutable" },
  });
  return Response.json({ url: `${publicUrl}/${key}` }, { status: 201 });
}
