/**
 * The verdict of the full host check (docs/internal/plans/plan_exec_hosts.md
 * §4.6), from what the check script printed and what the server saw through
 * its mount. Pure — the I/O lives in `tunnels.ts`.
 *
 * `down` is reserved for what makes a spawn impossible or unsafe: the host
 * cannot write its runtime dir, the server and the host do not see the same
 * tree (the agent would read config files that are not there), or a tunnel
 * does not answer (no MCP, no hooks). `degraded` keeps the host usable but
 * says what an operator should fix.
 */

import type { ExecHostCheckDetails, ExecHostHealthState } from './index.js';
import type { HostCheckOutput } from './ssh.js';

export interface HostCheckInput {
  output: HostCheckOutput;
  /** Error writing the server's marker through the mount, or `null`. */
  serverWriteError: string | null;
  /** The host's marker read back through the mount: `true`, or the error. */
  hostMarker: true | string;
  latencyMs: number;
  now: number;
}

export interface HostCheckVerdict {
  state: Exclude<ExecHostHealthState, 'unknown'>;
  reason: string | null;
  details: ExecHostCheckDetails;
}

export function evaluateHostCheck(input: HostCheckInput): HostCheckVerdict {
  const f = input.output.facts;
  const fatal: string[] = [];
  const minor: string[] = [];

  if (!input.output.complete) fatal.push('unreachable: the check script did not complete');
  const hostWritable = f.hostWrite === 'ok';
  if (input.output.complete && !hostWritable) {
    fatal.push('runtime-unwritable: the host cannot write <hostRoot>/runtime');
  }
  if (input.serverWriteError !== null) {
    fatal.push(`mount-unavailable: ${input.serverWriteError}`);
  }
  const serverToHost = f.serverMarker === 'ok';
  if (input.serverWriteError === null && input.output.complete && !serverToHost) {
    fatal.push('mount-mismatch: the host does not see what the server writes through its mount');
  }
  const hostToServer = input.hostMarker === true;
  if (input.output.complete && hostWritable && !hostToServer) {
    fatal.push(`mount-mismatch: the server does not see the host's marker (${String(input.hostMarker)})`);
  }

  const curlMissing = f.curl === 'missing';
  const mcp = curlMissing ? null : (f['tunnel.mcp'] ?? null);
  const hook = curlMissing ? null : (f['tunnel.hook'] ?? null);
  if (input.output.complete && !curlMissing) {
    const dead = [
      ...(mcp === null || mcp === '000' ? ['mcp'] : []),
      ...(hook === null || hook === '000' ? ['hook'] : []),
    ];
    if (dead.length > 0) fatal.push(`tunnel-down: no answer on the ${dead.join(' and ')} forward`);
  }
  if (curlMissing) minor.push('curl not found on the host: hooks cannot reach the server');

  const binaries = input.output.binaries;
  const found = Object.values(binaries).filter((b) => b.path !== null);
  if (input.output.complete && found.length === 0) {
    minor.push('no provider CLI found on the host (bash -lc)');
  }
  const seed = input.output.seed !== null;
  if (input.output.complete && !seed) {
    minor.push('no ~/.claude.json on the host: claude sessions start from a minimal seed');
  }

  const issues = [...fatal, ...minor];
  const state = fatal.length > 0 ? 'down' : minor.length > 0 ? 'degraded' : 'ok';
  return {
    state,
    reason: issues[0] ?? null,
    details: {
      checkedAt: input.now,
      latencyMs: input.latencyMs,
      binaries,
      mount: { hostWritable, serverToHost, hostToServer },
      tunnel: { mcp, hook },
      seed,
      geminiOAuth: f.geminiOAuth === '1',
      issues,
    },
  };
}
