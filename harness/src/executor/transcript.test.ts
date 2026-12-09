import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import {
  exportSession,
  hasTranscript,
  projectDirFor,
  restoreSession,
  transcriptPath,
} from "./transcript.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(resolve(tmpdir(), "caddie-transcript-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Two entries, the shape Claude Code writes. */
const jsonl =
  JSON.stringify({ type: "user", cwd: "/Users/x/.caddie", message: { role: "user" } }) +
  "\n" +
  JSON.stringify({ type: "assistant", cwd: "/Users/x/.caddie", message: { role: "assistant" } }) +
  "\n";

describe("projectDirFor", () => {
  it("slugs every non-alphanumeric character, not just separators", () => {
    // The "." in ~/.caddie counts: getting this wrong means --resume looks in a
    // directory that doesn't exist and silently starts a new conversation.
    expect(projectDirFor("/Users/x/.caddie", "/home")).toBe(
      resolve("/home", ".claude", "projects", "-Users-x--caddie")
    );
  });

  it("gives the container's workspace a different directory from the host's", () => {
    expect(projectDirFor("/workspace", "/root")).not.toBe(projectDirFor("/root/.caddie", "/root"));
  });
});

describe("exportSession", () => {
  it("reads the transcript for a session", async () => {
    const workspace = "/workspace";
    await mkdir(projectDirFor(workspace, home), { recursive: true });
    await writeFile(transcriptPath("sess-1", { workspace, home }), jsonl);

    const exported = await exportSession("sess-1", { workspace, home });
    expect(exported).toEqual({ sessionId: "sess-1", jsonl });
  });

  it("returns null when there is no transcript", async () => {
    // An ordinary outcome: a run that failed before the CLI wrote anything.
    // The caller starts a fresh session rather than failing.
    expect(await exportSession("missing", { workspace: "/workspace", home })).toBeNull();
  });

  it("returns null for an empty session id", async () => {
    expect(await exportSession("", { workspace: "/workspace", home })).toBeNull();
  });

  it("returns null for an empty transcript file", async () => {
    const workspace = "/workspace";
    await mkdir(projectDirFor(workspace, home), { recursive: true });
    await writeFile(transcriptPath("blank", { workspace, home }), "\n");
    expect(await exportSession("blank", { workspace, home })).toBeNull();
  });
});

describe("hasTranscript", () => {
  // The portal asks this *before* a run is dispatched, because it decides the
  // prompt too: a turn told to resume is sent only the new message, so a
  // transcript that turns out not to be here would leave the agent with
  // neither the history nor the session. It therefore has to agree with
  // `exportSession` in every case, including the odd ones below.

  it("is true when the transcript is on this machine", async () => {
    const workspace = "/workspace";
    await mkdir(projectDirFor(workspace, home), { recursive: true });
    await writeFile(transcriptPath("sess-1", { workspace, home }), jsonl);

    expect(await hasTranscript("sess-1", { workspace, home })).toBe(true);
  });

  it("is false when there is none", async () => {
    expect(await hasTranscript("missing", { workspace: "/workspace", home })).toBe(false);
  });

  it("is false for a transcript under a different workspace", async () => {
    // The project directory is a function of the working directory, so a
    // session exported from the container is not findable under the
    // orchestrator's workspace until it has been restored there.
    await mkdir(projectDirFor("/workspace", home), { recursive: true });
    await writeFile(transcriptPath("sess-1", { workspace: "/workspace", home }), jsonl);

    expect(await hasTranscript("sess-1", { workspace: "/root/.caddie", home })).toBe(false);
  });

  it("agrees with exportSession on an empty file", async () => {
    // Not a resumable conversation, and the two must not disagree about that.
    const workspace = "/workspace";
    await mkdir(projectDirFor(workspace, home), { recursive: true });
    await writeFile(transcriptPath("blank", { workspace, home }), "\n");

    expect(await hasTranscript("blank", { workspace, home })).toBe(false);
    expect(await exportSession("blank", { workspace, home })).toBeNull();
  });

  it("is false for an empty session id", async () => {
    expect(await hasTranscript("", { workspace: "/workspace", home })).toBe(false);
  });
});

describe("restoreSession", () => {
  it("writes the transcript where --resume will look for it", async () => {
    const path = await restoreSession(
      { sessionId: "sess-1", jsonl },
      { workspace: "/workspace", home }
    );
    expect(path).toBe(transcriptPath("sess-1", { workspace: "/workspace", home }));
    expect(await readFile(path, "utf-8")).toContain('"type":"user"');
  });

  it("rewrites each entry's cwd to the target workspace", async () => {
    // The orchestrator's workspace is ~/.caddie and the container's is
    // /workspace. Leaving the old cwd in place would tell a resumed agent it is
    // somewhere it isn't.
    const path = await restoreSession(
      { sessionId: "sess-1", jsonl },
      { workspace: "/workspace", home }
    );
    const lines = (await readFile(path, "utf-8")).trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).cwd)).toEqual(["/workspace", "/workspace"]);
  });

  it("leaves entries without a cwd alone", async () => {
    const summary = JSON.stringify({ type: "summary", summary: "a chat" });
    const path = await restoreSession(
      { sessionId: "s", jsonl: `${summary}\n` },
      { workspace: "/workspace", home }
    );
    expect((await readFile(path, "utf-8")).trim()).toBe(summary);
  });

  it("passes a line it cannot parse through rather than dropping it", async () => {
    // A transcript with one odd line is still a resumable conversation; losing
    // turns silently is worse than carrying a line we didn't understand.
    const path = await restoreSession(
      { sessionId: "s", jsonl: `${jsonl}not-json\n` },
      { workspace: "/workspace", home }
    );
    expect(await readFile(path, "utf-8")).toContain("not-json");
  });

  it("round-trips a session between two workspaces", async () => {
    // The whole point: a conversation started in one container continues in the
    // next one, via the orchestrator.
    const container = "/workspace";
    const orchestrator = "/home/agent/.caddie";

    await mkdir(projectDirFor(container, home), { recursive: true });
    await writeFile(transcriptPath("sess-1", { workspace: container, home }), jsonl);

    const exported = await exportSession("sess-1", { workspace: container, home });
    expect(exported).not.toBeNull();
    await restoreSession(exported!, { workspace: orchestrator, home });

    const landed = await exportSession("sess-1", { workspace: orchestrator, home });
    expect(JSON.parse(landed!.jsonl.trim().split("\n")[0]).cwd).toBe(orchestrator);
  });
});
