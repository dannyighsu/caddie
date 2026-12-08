import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import {
  collectAttachments,
  describeMissingAttachments,
  materializeAttachments,
  placementFor,
  rewriteAttachmentPaths,
  MAX_ATTACHMENT_BYTES,
  type WireAttachment,
} from "./attachments.js";

let host: string;
let container: string;

beforeEach(async () => {
  host = await mkdtemp(resolve(tmpdir(), "caddie-host-"));
  container = await mkdtemp(resolve(tmpdir(), "caddie-container-"));
});
afterEach(async () => {
  await rm(host, { recursive: true, force: true });
  await rm(container, { recursive: true, force: true });
});

/** A downloaded attachment, where a channel's downloader puts it. */
async function saveInbound(name: string, bytes: Buffer | string): Promise<string> {
  const dir = resolve(host, "runs", "2026-12", "7_monday", "artifacts", "slack-C123");
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, name);
  await writeFile(path, bytes);
  return path;
}

describe("placementFor", () => {
  it("mirrors the orchestrator's own layout, so the file lands under runs/", () => {
    // `runs/` is a seeded path (./seeded-paths.ts), so a coding session's
    // `git status` stays clean in the container that received it.
    expect(placementFor(resolve(host, "runs/2026-12/7_monday/artifacts/s/a.png"), host)).toBe(
      "runs/2026-12/7_monday/artifacts/s/a.png"
    );
  });

  it("puts a file from outside the workspace under runs/attachments", () => {
    expect(placementFor("/tmp/elsewhere/a.png", host)).toBe("runs/attachments/a.png");
  });

  it("never yields a path that escapes the workspace root", () => {
    expect(placementFor("/tmp/../../etc/passwd", host)).toBe("runs/attachments/passwd");
  });
});

describe("collectAttachments", () => {
  it("carries the bytes of each file the prompt names", async () => {
    const path = await saveInbound("shot.png", "the-bytes");

    const wire = await collectAttachments(
      [{ fileName: "shot.png", mimeType: "image/png", path }],
      host
    );

    expect(wire).toHaveLength(1);
    expect(wire[0].hostPath).toBe(path);
    expect(Buffer.from(wire[0].content!, "base64").toString()).toBe("the-bytes");
  });

  it("names a file it could not read instead of dropping it", async () => {
    // The run should be able to say "I couldn't see that", which it can only do
    // if it is told. Silently omitting it leaves the prompt pointing at a path
    // that doesn't exist in the container.
    const wire = await collectAttachments(
      [{ fileName: "gone.png", mimeType: "image/png", path: resolve(host, "gone.png") }],
      host
    );

    expect(wire[0].content).toBeUndefined();
    expect(wire[0].unavailable).toContain("could not be read");
  });

  it("withholds a file over the per-file ceiling, with its size", async () => {
    const path = await saveInbound("huge.mp4", Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));

    const wire = await collectAttachments(
      [{ fileName: "huge.mp4", mimeType: "video/mp4", path }],
      host
    );

    expect(wire[0].content).toBeUndefined();
    expect(wire[0].unavailable).toMatch(/10\.0 MB limit/);
  });

  it("is empty for a turn with no attachments, so nothing travels", async () => {
    expect(await collectAttachments([], host)).toEqual([]);
  });
});

describe("materializeAttachments", () => {
  it("writes the file and reports where it now is", async () => {
    const wire: WireAttachment[] = [
      {
        fileName: "shot.png",
        mimeType: "image/png",
        hostPath: "/home/someone/.caddie/runs/2026-12/7_monday/artifacts/slack-C1/shot.png",
        relPath: "runs/2026-12/7_monday/artifacts/slack-C1/shot.png",
        content: Buffer.from("the-bytes").toString("base64"),
      },
    ];

    const { paths, missing } = await materializeAttachments(wire, container);

    const local = paths.get(wire[0].hostPath)!;
    expect(local).toBe(resolve(container, wire[0].relPath));
    expect(await readFile(local, "utf-8")).toBe("the-bytes");
    expect(missing).toEqual([]);
  });

  it("refuses a placement that escapes the workspace", async () => {
    // The placement is the dispatcher's, but it crossed a wire to get here.
    const { paths, missing } = await materializeAttachments(
      [
        {
          fileName: "passwd",
          mimeType: "text/plain",
          hostPath: "/host/passwd",
          relPath: "../../etc/passwd",
          content: Buffer.from("x").toString("base64"),
        },
      ],
      container
    );

    expect(paths.size).toBe(0);
    expect(missing[0].reason).toContain("outside the workspace");
  });

  it("passes a withheld file's reason through to the missing list", async () => {
    const { missing } = await materializeAttachments(
      [
        {
          fileName: "huge.mp4",
          mimeType: "video/mp4",
          hostPath: "/host/huge.mp4",
          relPath: "runs/attachments/huge.mp4",
          unavailable: "it is 40.0 MB, over the limit",
        },
      ],
      container
    );

    expect(missing).toEqual([{ fileName: "huge.mp4", reason: "it is 40.0 MB, over the limit" }]);
  });
});

describe("rewriteAttachmentPaths", () => {
  it("points the prompt at the copy in this container", () => {
    const prompt =
      "Attachments:\nAttached image: shot.png — saved to /home/d/.caddie/a/shot.png " +
      "(read this file to view the image)";

    const rewritten = rewriteAttachmentPaths(
      prompt,
      new Map([["/home/d/.caddie/a/shot.png", "/workspace/a/shot.png"]])
    );

    expect(rewritten).toContain("saved to /workspace/a/shot.png");
    expect(rewritten).not.toContain("/home/d");
  });

  it("rewrites every occurrence, since history can name the file again", () => {
    const prompt = "earlier: /host/a.png\n\nnow: /host/a.png";
    expect(rewriteAttachmentPaths(prompt, new Map([["/host/a.png", "/w/a.png"]]))).toBe(
      "earlier: /w/a.png\n\nnow: /w/a.png"
    );
  });

  it("leaves a prompt with no attachments alone", () => {
    expect(rewriteAttachmentPaths("hello", new Map())).toBe("hello");
  });
});

describe("describeMissingAttachments", () => {
  it("tells the run not to read a path that isn't here", () => {
    const note = describeMissingAttachments([{ fileName: "huge.mp4", reason: "it is too large" }]);
    expect(note).toContain("huge.mp4: it is too large");
    expect(note).toContain("do not exist here");
  });

  it("is silent when everything arrived", () => {
    expect(describeMissingAttachments([])).toBeNull();
  });
});
