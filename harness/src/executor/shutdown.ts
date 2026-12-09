/**
 * Graceful shutdown for the container runner
 *
 * What `containers/runner/server.mjs` does when the platform tells it to stop.
 * Kept here rather than in the server so it is built, typed and tested with the
 * rest of the harness — the server only installs it.
 *
 * **The budget.** Cloudflare Containers stop an instance by sending `SIGTERM`
 * to the container's main process and `SIGKILL` if it is still running fifteen
 * minutes later. From "Rollouts" (developers.cloudflare.com/containers/
 * platform-details/rollouts/): "The platform sends `SIGTERM` to the main
 * process in the container so it can stop accepting new work and finish
 * in-flight work. … The process has up to 15 minutes to exit after `SIGTERM`.
 * If the process is still running after 15 minutes, the platform sends
 * `SIGKILL`." The architecture page adds that for other planned stops "the time
 * available for cleanup depends on what triggered the stop", so nothing here
 * assumes the full window: the work is front-loaded and the deadline is well
 * inside it.
 *
 * **The sequence**, all of it within `deadlineMs` of the signal:
 *
 *   1. Refuse new runs (`Runner.shuttingDown`, which the server turns into a
 *      503 the dispatcher retries until a replacement instance is up).
 *   2. `Runner.interrupt()`: stop the engine, push the turn's work in progress
 *      to its branch, and finish the run as *interrupted by a runner redeploy*.
 *      Seconds to a minute — a `SIGTERM` the CLI handles, then a `git commit`
 *      and a fast-forward push.
 *   3. `Runner.drained()`: keep answering polls until the orchestrator has
 *      collected that result, up to `collectTimeoutMs`. The dispatcher
 *      long-polls, so this is usually milliseconds after step 2.
 *   4. Exit 0 — on our terms, before the platform has to `SIGKILL` anything.
 *
 * If a step overruns, the deadline exits anyway: by then the branch push either
 * happened or will not, and a process that outlives its own shutdown only
 * delays the replacement. A run whose result was not collected is what the
 * orchestrator's lost-run path is for (MAT-181), and its retry is pointed at
 * the branch this pushed.
 *
 * **Node as PID 1.** The image starts `node containers/runner/server.mjs`
 * directly, so the server is PID 1 in the container — and the kernel delivers
 * no signal to PID 1 that has no handler for it. Before this handler existed,
 * the server therefore *ignored* the platform's `SIGTERM` while the `claude`
 * child (exit 143) did not, which is why the 2026-12-09 failure arrived as a
 * bare "exited with code 143" from a runner that was otherwise still up.
 */

/** What the shutdown needs from the runner. `Runner` satisfies it. */
export interface ShutdownTarget {
  interrupt(): Promise<void>;
  drained(timeoutMs: number): Promise<boolean>;
}

export interface GracefulShutdownConfig {
  runner: ShutdownTarget;
  /**
   * How long to keep serving polls for a finished result nobody has collected.
   * Three minutes: the dispatcher long-polls and normally collects in
   * milliseconds, and its plain poll is every five seconds, so this covers a
   * stalled connection or two with margin.
   */
  collectTimeoutMs?: number;
  /**
   * The hard ceiling from the signal to `exit`. Twelve minutes, three short of
   * the platform's fifteen, so the exit is always ours.
   */
  deadlineMs?: number;
  /** Which signals mean "stop". */
  signals?: NodeJS.Signals[];
  /** Exit the process. Injected for tests; defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Where to listen for the signals. Injected for tests; defaults to `process`. */
  emitter?: Pick<NodeJS.Process, "once">;
}

export const DEFAULT_COLLECT_TIMEOUT_MS = 3 * 60 * 1000;
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 12 * 60 * 1000;

/**
 * Install the handler. Returns `stopping()`, the server's cue to refuse new
 * runs, and `shutdown()`, which is what the signal calls — exposed so a caller
 * can trigger the same sequence without a signal.
 */
export function installGracefulShutdown(config: GracefulShutdownConfig): {
  stopping: () => boolean;
  shutdown: (signal: string) => Promise<void>;
} {
  const {
    runner,
    collectTimeoutMs = DEFAULT_COLLECT_TIMEOUT_MS,
    deadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS,
    signals = ["SIGTERM", "SIGINT"],
    exit = (code: number) => process.exit(code),
    emitter = process,
  } = config;

  let stopping = false;

  async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    const startedAt = Date.now();
    console.log(
      `[Runner] Received ${signal}: interrupting any turn in flight, saving its ` +
        `work to its branch, and exiting within ${Math.round(deadlineMs / 60_000)} minutes`
    );
    const deadline = setTimeout(() => {
      console.error(
        `[Runner] Shutdown did not finish within ${deadlineMs}ms of ${signal}; exiting anyway`
      );
      exit(1);
    }, deadlineMs);
    deadline.unref?.();

    try {
      await runner.interrupt();
      const collected = await runner.drained(collectTimeoutMs);
      console.log(
        `[Runner] Shutdown complete in ${Date.now() - startedAt}ms` +
          (collected
            ? ""
            : ` — a finished result was never collected; the orchestrator will see the run as lost`)
      );
    } catch (err) {
      console.error(
        `[Runner] Shutdown failed: ${err instanceof Error ? err.stack || err.message : err}`
      );
    } finally {
      clearTimeout(deadline);
    }
    // A beat for the response that carried the result to leave the socket.
    await new Promise((r) => setTimeout(r, 250));
    exit(0);
  }

  for (const signal of signals) {
    emitter.once(signal, () => void shutdown(signal));
  }

  return { stopping: () => stopping, shutdown };
}
