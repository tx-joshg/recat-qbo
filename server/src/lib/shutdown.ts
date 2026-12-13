// Graceful shutdown. On SIGTERM (docker stop, an Umbrel update, a Railway
// deploy) or SIGINT the server:
//   1. reports unhealthy on /healthz and stops the background scheduler, so no
//      new sync, post or autopilot tick starts;
//   2. stops accepting connections and closes idle keep-alive sockets;
//   3. waits for in-flight requests and background work to finish, up to a
//      deadline, so a QuickBooks write in progress completes and is recorded
//      instead of being cut off and left for the stuck-POSTING sweep;
//   4. disconnects from the database and exits.
// A second signal, or the deadline passing, exits immediately.

import type { Server } from 'node:http';

export interface ShutdownDeps {
  server: Server;
  /** Stop starting new background work. */
  stopJobs: () => void;
  /** Resolves once background work already running has finished. */
  drainJobs: () => Promise<void>;
  /** Close shared resources (the database pool). */
  close: () => Promise<void>;
  timeoutMs: number;
  exit: (code: number) => void;
  log?: (message: string) => void;
}

let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Test seam: forget a previous shutdown. */
export function resetShutdownStateForTests(): void {
  shuttingDown = false;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    // Keep-alive sockets become idle as their requests finish; close them as
    // they do, or server.close() would wait on them until the deadline.
    const sweep = setInterval(() => server.closeIdleConnections(), 250);
    sweep.unref();
    server.close(() => {
      clearInterval(sweep);
      resolve();
    });
    server.closeIdleConnections();
  });
}

export async function shutdown(deps: ShutdownDeps, signal: string): Promise<void> {
  const log = deps.log ?? ((message: string) => console.log(message));
  if (shuttingDown) {
    log(`[recat] ${signal} received again, exiting now`);
    deps.exit(1);
    return;
  }
  shuttingDown = true;
  log(`[recat] ${signal} received, finishing in-flight work (up to ${Math.round(deps.timeoutMs / 1000)}s)`);

  let timedOut = false;
  const deadline = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, deps.timeoutMs);
    timer.unref();
  });

  deps.stopJobs();
  const drained = Promise.allSettled([closeServer(deps.server), deps.drainJobs()]);
  await Promise.race([drained, deadline]);

  if (timedOut) {
    // Past the deadline, exit without waiting on cleanup: closing the pool
    // can itself wait on the stalled work.
    log('[recat] shutdown deadline reached with work still running, exiting');
    deps.server.closeAllConnections();
    deps.exit(1);
    return;
  }
  log('[recat] in-flight work finished');
  try {
    // Cleanup gets whatever is left of the deadline, no more.
    await Promise.race([deps.close(), deadline]);
  } catch (err) {
    console.error('[recat] error while closing resources during shutdown:', err);
  }
  deps.exit(timedOut ? 1 : 0);
}

export function installShutdownHandlers(deps: ShutdownDeps): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      void shutdown(deps, signal);
    });
  }
}

/**
 * Log what would otherwise vanish. An unhandled rejection is logged and the
 * process keeps serving: it usually comes from fire-and-forget work, and
 * crashing would cut off unrelated requests mid-write. An uncaught exception
 * leaves the process in an unknown state, so it is logged and the process
 * exits for the container to restart it.
 */
export function installCrashLogging(): void {
  process.on('unhandledRejection', (reason) => {
    console.error('[recat] unhandled promise rejection:', reason);
  });
  process.on('uncaughtException', (err, origin) => {
    console.error(`[recat] uncaught exception (${origin}), exiting:`, err);
    process.exit(1);
  });
}
