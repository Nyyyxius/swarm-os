/**
 * `GET /exec-hosts` — read-only list of the execution hosts and their cached
 * health (docs/internal/plans/plan_exec_hosts.md §6). Hosts are declared in
 * `<dataDir>/exec-hosts.json`, never through the API (§4.1): there is no write
 * route on purpose. The key path is not echoed back.
 *
 * `POST /exec-hosts/:id/check` forces the prepare round trip (master + light
 * check) and answers the resulting health — the on-demand half of the health
 * check; the full check (binaries, mount marker) is Lot 3.
 */

import { Router, type Request, type Response } from 'express';
import type { Spawner } from '../../modules/spawner/index.js';
import { isRemoteExecHost, type ExecHost } from '../../modules/exec-hosts/index.js';
import { execHostHttpError } from '../exec-host-ingress.js';

function view(spawner: Spawner, h: ExecHost): object {
  return {
    id: h.id,
    kind: h.kind,
    enabled: h.enabled,
    target: h.ssh?.target ?? null,
    maxAgents: h.maxAgents,
    ...(isRemoteExecHost(h)
      ? {
          mount: h.remote.mount,
          hostRoot: h.remote.hostRoot,
          remotePorts: h.remote.remotePorts,
        }
      : {}),
    health: spawner.execHosts.health(h.id),
  };
}

export function createExecHostsRouter(spawner: Spawner): Router {
  const router = Router();

  router.get('/exec-hosts', (_req: Request, res: Response) => {
    let hosts: ExecHost[];
    try {
      hosts = spawner.execHosts.list();
    } catch {
      // An incomplete built-in ssh config must not hide the user-defined hosts.
      hosts = spawner.execHosts.listRemote();
    }
    res.json({
      hosts: hosts.map((h) => view(spawner, h)),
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
    res.json(view(spawner, host));
  });

  return router;
}
