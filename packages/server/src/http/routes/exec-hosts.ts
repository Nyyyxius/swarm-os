/**
 * `GET /exec-hosts` — read-only list of the execution hosts and their cached
 * health (docs/internal/plans/plan_exec_hosts.md §6). Hosts are declared in
 * `<dataDir>/exec-hosts.json`, never through the API (§4.1): there is no write
 * route on purpose. The key path is not echoed back.
 *
 * `POST /exec-hosts/:id/check` forces the full host check (§4.6: master,
 * mount safety, two-way mount markers, tunnels, provider CLIs, trust seed) and
 * answers the resulting view; a down host is a 200 with `health.state: down`
 * (the check itself worked). Spawns run the same check lazily (TTL 60 s).
 */

import { Router, type Request, type Response } from 'express';
import type { Spawner } from '../../modules/spawner/index.js';
import { execFile } from 'node:child_process';
import {
  BUILTIN_EXEC_HOST_ID,
  isRemoteExecHost,
  type ExecHost,
} from '../../modules/exec-hosts/index.js';
import { CHECK_TTL_MS } from '../../modules/exec-hosts/tunnels.js';
import { execHostHttpError } from '../exec-host-ingress.js';

/**
 * SHA256 fingerprints of the host keys pinned in a host's `known_hosts`
 * (`accept-new` on first connect, §4.1), for the operator to compare with the
 * host's own. `[]` before the first connection. Local file, never the mount.
 */
async function fingerprints(knownHostsPath: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('ssh-keygen', ['-l', '-E', 'sha256', '-f', knownHostsPath], { timeout: 5_000 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(
        stdout
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .map((l) => {
            const f = l.split(/\s+/);
            // `<bits> SHA256:<b64> <host> (<type>)`
            return `${f[f.length - 1]?.replace(/[()]/g, '') ?? ''} ${f[1] ?? ''}`.trim();
          }),
      );
    });
  });
}

async function view(spawner: Spawner, h: ExecHost): Promise<object> {
  const health = spawner.execHosts.health(h.id);
  const checkedAt = health.details?.checkedAt ?? null;
  return {
    id: h.id,
    kind: h.kind,
    builtin: h.id === BUILTIN_EXEC_HOST_ID,
    enabled: h.enabled,
    target: h.ssh?.target ?? null,
    maxAgents: h.maxAgents,
    liveAgents: spawner.liveSessionsOnHost(h.id),
    ...(isRemoteExecHost(h)
      ? {
          mount: h.remote.mount,
          hostRoot: h.remote.hostRoot,
          remotePorts: h.remote.remotePorts,
          hostKeyFingerprints: await fingerprints(h.remote.knownHostsPath),
        }
      : {}),
    health: {
      state: health.state,
      reason: health.reason,
      at: health.at,
      /** The last full check is older than its TTL: the next spawn redoes it. */
      stale: checkedAt === null || Date.now() - checkedAt > CHECK_TTL_MS,
      details: health.details ?? null,
    },
  };
}

export function createExecHostsRouter(spawner: Spawner): Router {
  const router = Router();

  router.get('/exec-hosts', async (_req: Request, res: Response) => {
    let hosts: ExecHost[];
    try {
      hosts = spawner.execHosts.list();
    } catch {
      // An incomplete built-in ssh config must not hide the user-defined hosts.
      hosts = spawner.execHosts.listRemote();
    }
    res.json({
      hosts: await Promise.all(hosts.map((h) => view(spawner, h))),
      fileError: spawner.execHosts.fileError(),
    });
  });

  router.post('/exec-hosts/:id/check', async (req: Request<{ id: string }>, res: Response) => {
    const host = spawner.execHosts.get(req.params.id);
    if (!host) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    try {
      await spawner.execHostTunnels.ensureReady(host, { force: true });
    } catch (err) {
      const mapped = execHostHttpError(err);
      if (!mapped) throw err;
    }
    res.json(await view(spawner, host));
  });

  return router;
}
