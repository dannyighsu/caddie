/**
 * Claude Code live session
 *
 * One `claude` subprocess held open across many turns, fed newline-delimited
 * JSON on stdin (`--input-format stream-json`) and read back the same way.
 *
 * Why this exists (MAT-155): the one-shot path closes stdin immediately, so
 * there is no channel into a running agent. A second message arriving for the
 * same conversation therefore started a second concurrent process — the agent
 * ran twice, each copy unaware of the other, and the second one saw the first
 * message only as rendered history. Holding stdin open turns that second
 * message into what it actually is: another turn of the same conversation, or,
 * if the agent is still working, a steer of the turn in flight.
 *
 * The steering semantics are the engine's, not ours: an injected message is
 * picked up at the next tool boundary, which is why a mid-turn correction lands
 * promptly but not instantaneously. Both the original `send()` and the steering
 * `send()` settle on the same `result` event, because there is only one turn.
 */

import { spawn, type ChildProcess } from "child_process";
import type {
  AgentRuntimeOutput,
  AgentRuntimeSession,
  MCPServerFailure,
  SessionCloseOpts,
  SessionExitReason,
} from "./types.js";

/** A `result` event from the CLI, mapped to the harness's output shape. */
export function resultToOutput(parsed: Record<string, any>): AgentRuntimeOutput {
  return {
    output: parsed.structured_output ?? null,
    sessionId: parsed.session_id ?? "",
    rawText: parsed.result ?? "",
    error: parsed.is_error ? (parsed.result ?? "Unknown error") : undefined,
    usage: parsed.usage
      ? {
          ...parsed.usage,
          totalCostUsd: parsed.total_cost_usd,
          durationMs: parsed.duration_ms,
          numTurns: parsed.num_turns,
        }
      : undefined,
  };
}

/**
 * The MCP servers an `init` event reports as not connected.
 *
 * The CLI connects its servers only once it has a message to work on, and
 * says how that went in the `init` event it emits before the first model call:
 * `mcp_servers: [{ name, status }]`, where `connected` is the good case and
 * anything else that isn't still `pending` is a server the run will not have.
 * The event carries a status word, not the reason — the CLI writes the reason
 * to its own per-server log — which is why the harness probes hosted servers
 * itself before launch (capability/mcp-preflight.ts) and this is the backstop
 * for everything that probe doesn't cover.
 */
export function mcpFailuresOf(ev: Record<string, any>): MCPServerFailure[] | null {
  if (ev.type !== "system" || ev.subtype !== "init" || !Array.isArray(ev.mcp_servers)) {
    return null;
  }
  return ev.mcp_servers
    .filter(
      (s: any) =>
        typeof s?.name === "string" &&
        typeof s?.status === "string" &&
        s.status !== "connected" &&
        s.status !== "pending"
    )
    .map((s: any) => ({ name: s.name, status: s.status }));
}

export interface StreamSessionOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Wall-clock ceiling for a single turn. Not for the session as a whole. */
  turnTimeoutMs: number;
  /**
   * The complete environment for the subprocess — already merged by the
   * caller, not layered over `process.env` here. Keeping the merge in one
   * place (the runtime) is what stops a session inheriting more of the
   * portal's environment than a one-shot run does.
   */
  /** How long the process may sit with no turn in flight before shutting down. */
  idleTimeoutMs: number;
  onExit?: (reason: SessionExitReason) => void;
}

/** A turn awaiting its `result` event. */
interface PendingTurn {
  resolve: (out: AgentRuntimeOutput) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class ClaudeCodeStreamSession implements AgentRuntimeSession {
  private proc: ChildProcess;
  private buffer = "";
  private stderrTail = "";
  private pending: PendingTurn | null = null;
  /** The in-flight turn's promise, shared by every `send()` that joins it. */
  private pendingPromise: Promise<AgentRuntimeOutput> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private exited = false;
  private spawned = false;
  private exitReason: SessionExitReason = "died";
  private readyPromise: Promise<void>;
  private sid = "";
  /** What the latest `init` event said about MCP servers; null until one arrives. */
  private mcpFailures: MCPServerFailure[] | null = null;
  private readonly opts: StreamSessionOptions;

  constructor(opts: StreamSessionOptions) {
    this.opts = opts;
    const logArgs = opts.args.map((a) => (a.length > 120 ? `"${a.slice(0, 120)}..."` : a));
    console.log(`[ClaudeCodeSession] Spawning: ${opts.binary} ${logArgs.join(" ")}`);
    console.log(`[ClaudeCodeSession] cwd: ${opts.cwd}`);

    this.proc = spawn(opts.binary, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Ready means "the process is up and will accept a message", which is the
    // `spawn` event — NOT the engine's `init` event.
    //
    // That distinction matters and is easy to get wrong: the CLI emits nothing
    // at all until it has received its first message on stdin, so the session
    // id does not exist yet at open time. Waiting for it here deadlocks — the
    // caller waits for an id that only arrives once the caller sends, and the
    // caller never sends because it is still waiting. `sessionId` is therefore
    // empty until the first turn starts, and filled from the first event that
    // carries one.
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.onReady = resolve;
      this.onReadyFailed = reject;
    });
    this.proc.once("spawn", () => {
      this.spawned = true;
      this.onReady();
    });

    this.proc.stdout?.on("data", (chunk: Buffer) => this.consume(chunk.toString()));
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.stderrTail = (this.stderrTail + text).slice(-2000);
      process.stderr.write(`[claude] ${text}`);
    });
    this.proc.on("error", (err) => this.die(new Error(`Failed to spawn claude: ${err.message}`)));
    this.proc.on("close", (code, signal) => {
      const detail = this.stderrTail.trim().slice(-500) || "no output";
      // Say *how* it ended. 143 is 128 + SIGTERM: the CLI caught the signal and
      // exited with it, which is what a container shutdown looks like from in
      // here and is not the same thing as the engine crashing. A process
      // killed outright reports a null code and the signal instead.
      const how =
        signal != null
          ? `was killed by ${signal}`
          : code === 143
            ? `exited with code 143 (SIGTERM)`
            : `exited with code ${code}`;
      this.die(
        code === 0 && this.exitReason === "closed"
          ? null
          : this.exitReason === "interrupted"
            ? new Error(`claude session was stopped mid-turn by its host (${how}): ${detail}`)
            : new Error(`claude session ${how}: ${detail}`)
      );
    });

    this.armIdleTimer();
  }

  private onReady: () => void = () => {};
  private onReadyFailed: (err: Error) => void = () => {};

  /**
   * Resolves once the subprocess is up and able to take a message; rejects if
   * it failed to start at all.
   */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  get sessionId(): string {
    return this.sid;
  }

  get busy(): boolean {
    return this.pending !== null;
  }

  get closed(): boolean {
    return this.exited;
  }

  async send(prompt: string): Promise<AgentRuntimeOutput> {
    if (this.exited) {
      throw new Error("cannot send into a closed session");
    }
    this.clearIdleTimer();

    const message = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    };
    try {
      this.proc.stdin?.write(JSON.stringify(message) + "\n");
    } catch (err) {
      throw new Error(`failed to write to session stdin: ${(err as Error).message}`);
    }

    // A send while a turn is in flight is a steer: it joins that turn, and
    // there is exactly one result to wait for. Returning the existing promise
    // is what encodes "no second run" in the type system rather than in a
    // comment.
    if (this.pending) {
      console.log("[ClaudeCodeSession] Steering the in-flight turn");
      return this.pendingPromise!;
    }

    this.pendingPromise = new Promise<AgentRuntimeOutput>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.exitReason = "turn-timeout";
        this.proc.kill();
        this.die(new Error(`claude turn timed out after ${this.opts.turnTimeoutMs}ms`));
      }, this.opts.turnTimeoutMs);
      this.pending = { resolve, reject, timer };
    });
    return this.pendingPromise;
  }

  async close(opts: SessionCloseOpts = {}): Promise<void> {
    if (this.exited) return;
    this.exitReason = opts.interrupt ? "interrupted" : "closed";
    this.clearIdleTimer();
    try {
      this.proc.stdin?.end();
    } catch {
      // Already gone; the close handler will settle everything.
    }
    // Ending stdin asks the engine to finish up, which it does *after* the turn
    // in flight — minutes away, possibly. When the host is going down that is
    // time it doesn't have, so the process is signalled straight away. SIGTERM
    // first: the CLI handles it and flushes its transcript, which is what the
    // next turn's `--resume` reads.
    if (opts.interrupt) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
    await new Promise<void>((resolve) => {
      if (this.exited) return resolve();
      const kill = setTimeout(() => {
        this.proc.kill("SIGKILL");
      }, 10_000);
      this.proc.once("close", () => {
        clearTimeout(kill);
        resolve();
      });
    });
  }

  // --- stream parsing ---

  private consume(text: string): void {
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let ev: Record<string, any>;
      try {
        ev = JSON.parse(line);
      } catch {
        // Not every line the CLI writes is an event we know; a malformed one is
        // not worth failing a turn over.
        continue;
      }
      this.handleEvent(ev);
    }
  }

  private handleEvent(ev: Record<string, any>): void {
    if (typeof ev.session_id === "string" && !this.sid) {
      this.sid = ev.session_id;
      this.onReady();
    }
    const failures = mcpFailuresOf(ev);
    if (failures) {
      this.mcpFailures = failures;
      if (failures.length > 0) {
        console.warn(
          `[ClaudeCodeSession] MCP servers not connected: ` +
            failures.map((f) => `${f.name} (${f.status})`).join(", ")
        );
      }
    }
    if (ev.type !== "result") return;

    const turn = this.pending;
    this.pending = null;
    this.pendingPromise = null;
    if (turn) {
      clearTimeout(turn.timer);
      const out = resultToOutput(ev);
      // The engine reports its own id on every event; prefer it over the one
      // we recorded at init, which is the same value but could be empty if the
      // init event was missed.
      turn.resolve({
        ...out,
        sessionId: out.sessionId || this.sid,
        ...(this.mcpFailures?.length ? { mcpFailures: this.mcpFailures } : {}),
      });
    }
    // Idle again: start counting down to shutdown.
    this.armIdleTimer();
  }

  // --- lifetime ---

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.opts.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      console.log(
        `[ClaudeCodeSession] Idle ${this.opts.idleTimeoutMs}ms — closing session ${this.sid}`
      );
      void this.close();
    }, this.opts.idleTimeoutMs);
    // Don't hold the process open just to time a session out.
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * The process is gone. Settle anything still waiting — a turn that never got
   * its result is a failure, not a silent hang — and notify the owner so it
   * stops routing messages here.
   */
  private die(err: Error | null): void {
    if (this.exited) return;
    this.exited = true;
    this.clearIdleTimer();

    const turn = this.pending;
    this.pending = null;
    this.pendingPromise = null;
    if (turn) {
      clearTimeout(turn.timer);
      turn.reject(err ?? new Error("claude session ended before the turn completed"));
    }
    // A process that died before it ever spawned is a failure to open, not a
    // failure of a turn; reject the open so no dead session is handed out.
    if (err && !this.spawned) this.onReadyFailed(err);

    this.opts.onExit?.(this.exitReason);
  }
}
