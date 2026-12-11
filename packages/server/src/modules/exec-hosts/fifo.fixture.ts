/**
 * Test fixture: plant a FIFO where the server expects one of its own files
 * (docs/internal/plans/plan_exec_hosts.md §13 — a hostile host can do exactly
 * that in its export).
 *
 * The code under test must fail FAST on it. A regression would instead block a
 * SYNC call forever — beyond the reach of a vitest timeout, since the event
 * loop itself is stuck — so every FIFO gets a "rescuer": a separate process
 * that opens it read-write after `RESCUE_AFTER_S` seconds (which unblocks any
 * opener on either side) and closes it again. A regression then shows up as a
 * slow call (assert `ms < FAST_MS`), never as a hung test run.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

export const RESCUE_AFTER_S = 4;
/** Far above a real failure (sub-millisecond), far below the rescue. */
export const FAST_MS = 1_500;

const rescuers: ChildProcess[] = [];

/** `mkfifo p`, with a rescuer. Call `killFifoRescuers()` in `afterEach`. */
export function plantFifo(p: string): void {
  execFileSync('mkfifo', [p]);
  rescuers.push(
    spawn('sh', ['-c', `sleep ${RESCUE_AFTER_S}; exec 3<>"$1"; sleep 1`, 'rescuer', p], {
      stdio: 'ignore',
    }),
  );
}

export function killFifoRescuers(): void {
  for (const r of rescuers.splice(0)) r.kill('SIGKILL');
}

/** Run `fn`, report how long it took and what it threw. */
export function timed<T>(fn: () => T): { ms: number; value?: T; error?: unknown } {
  const t0 = Date.now();
  try {
    const value = fn();
    return { ms: Date.now() - t0, value };
  } catch (error) {
    return { ms: Date.now() - t0, error };
  }
}

export async function timedAsync<T>(
  fn: () => Promise<T>,
): Promise<{ ms: number; value?: T; error?: unknown }> {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ms: Date.now() - t0, value };
  } catch (error) {
    return { ms: Date.now() - t0, error };
  }
}
