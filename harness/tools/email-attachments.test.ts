import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectAttachments, MAX_ATTACHMENTS, MAX_TOTAL_BYTES } from "./email-attachments.mjs";
import { mimeTypeFor, readWorkspaceFile } from "./workspace-file.mjs";

let workspace: string;
let outside: string;

async function put(path: string, body = "x") {
  const full = join(workspace, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, body);
  return full;
}

// The workspace sits *inside* `outside`, so "../secret.txt" from the workspace
// names a file that really exists — otherwise the traversal tests would pass
// for the wrong reason (a "not found" rather than a refusal).
beforeEach(async () => {
  outside = await mkdtemp(join(tmpdir(), "out-"));
  workspace = join(outside, "ws");
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  await rm(outside, { recursive: true, force: true });
});

describe("collectAttachments", () => {
  it("reads a workspace file into the wire shape", async () => {
    await put("runs/artifacts/photo.jpeg", "bytes");

    const got = await collectAttachments(workspace, ["runs/artifacts/photo.jpeg"]);

    expect(got).toEqual([
      {
        filename: "photo.jpeg",
        mimeType: "image/jpeg",
        contentBase64: Buffer.from("bytes").toString("base64"),
      },
    ]);
  });

  it("accepts a single path as a bare string", async () => {
    await put("a.pdf");
    const got = await collectAttachments(workspace, "a.pdf");
    expect(got).toHaveLength(1);
    expect(got![0].mimeType).toBe("application/pdf");
  });

  it("returns undefined when there is nothing to attach", async () => {
    expect(await collectAttachments(workspace, undefined)).toBeUndefined();
    expect(await collectAttachments(workspace, [])).toBeUndefined();
    expect(await collectAttachments(workspace, ["  "])).toBeUndefined();
  });

  // The bug this whole path exists to prevent: mail that goes out silently
  // missing the file the agent meant to send.
  it("fails the call rather than sending without a missing file", async () => {
    await put("here.png");
    await expect(collectAttachments(workspace, ["here.png", "gone.png"])).rejects.toThrow(
      "File not found: gone.png",
    );
  });

  it("refuses a path that climbs out of the workspace", async () => {
    await writeFile(join(outside, "secret.txt"), "s");
    await expect(collectAttachments(workspace, ["../secret.txt"])).rejects.toThrow(
      /inside your working directory/,
    );
  });

  it("refuses an absolute path outside the workspace", async () => {
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "s");
    await expect(collectAttachments(workspace, [secret])).rejects.toThrow(
      /inside your working directory/,
    );
  });

  it("refuses a symlink that escapes the workspace", async () => {
    await writeFile(join(outside, "secret.txt"), "s");
    await mkdir(join(workspace, "runs"), { recursive: true });
    await symlink(join(outside, "secret.txt"), join(workspace, "runs", "link.txt"));
    await expect(collectAttachments(workspace, ["runs/link.txt"])).rejects.toThrow(
      /inside your working directory/,
    );
  });

  it("refuses a directory", async () => {
    await mkdir(join(workspace, "runs"), { recursive: true });
    await expect(collectAttachments(workspace, ["runs"])).rejects.toThrow("Not a file: runs");
  });

  it("refuses more files than the per-message limit", async () => {
    const paths: string[] = [];
    for (let i = 0; i <= MAX_ATTACHMENTS; i++) {
      await put(`f${i}.txt`);
      paths.push(`f${i}.txt`);
    }
    await expect(collectAttachments(workspace, paths)).rejects.toThrow(/limit is 10 per message/);
  });

  it("refuses one file over the size cap", async () => {
    await put("big.bin", "x".repeat(MAX_TOTAL_BYTES + 1));
    await expect(collectAttachments(workspace, ["big.bin"])).rejects.toThrow(/the limit is/);
  });

  it("refuses a set whose total is over the cap", async () => {
    const half = "x".repeat(Math.ceil(MAX_TOTAL_BYTES * 0.6));
    await put("a.bin", half);
    await put("b.bin", half);
    await expect(collectAttachments(workspace, ["a.bin", "b.bin"])).rejects.toThrow(
      /These attachments total/,
    );
  });
});

describe("mimeTypeFor", () => {
  it("maps known extensions, case-insensitively", () => {
    expect(mimeTypeFor("a.PNG")).toBe("image/png");
    expect(mimeTypeFor("a.pdf")).toBe("application/pdf");
    expect(mimeTypeFor("a.csv")).toBe("text/csv");
  });

  // An unknown type is not a reason to refuse a send.
  it("falls back to octet-stream", () => {
    expect(mimeTypeFor("a.weird")).toBe("application/octet-stream");
    expect(mimeTypeFor("noextension")).toBe("application/octet-stream");
  });
});

describe("readWorkspaceFile", () => {
  it("returns the basename, size and bytes", async () => {
    await put("runs/deep/report.pdf", "hello");
    const got = await readWorkspaceFile(workspace, "runs/deep/report.pdf");
    expect(got.filename).toBe("report.pdf");
    expect(got.size).toBe(5);
    expect(got.data.toString()).toBe("hello");
  });

  it("skips the size check when no cap is given", async () => {
    await put("x.bin", "x".repeat(1000));
    await expect(readWorkspaceFile(workspace, "x.bin")).resolves.toBeTruthy();
  });
});
