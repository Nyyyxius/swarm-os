/**
 * The hook-only loopback listener (docs/internal/plans/plan_exec_hosts.md §4.4).
 *
 * Agents on a USER-DEFINED exec host reach the server through two reverse
 * forwards carried by that host's mux master: one to the MCP listener, one to
 * THIS listener. The main API port is never forwarded, so the host's loopback
 * never exposes the API — only the one route a hook needs.
 *
 * Deliberately minimal and separate:
 *  - binds 127.0.0.1 only (same invariant as MCP, plan §14), on an ephemeral
 *    port by default — the master is (re)built by this same process and
 *    forwards to whatever port we got, so there is nothing to collide with;
 *  - serves ONLY `POST /hooks/notification`; everything else is an opaque 404
 *    (no hint that the path space means anything);
 *  - hard body cap (256 KB, 413 above): a hook payload is a small JSON
 *    envelope, and this socket is reachable by any local user of the host;
 *  - NOT merged into the MCP listener: that one is a raw regex router with no
 *    body cap and a different auth model (per-session secret in the URL vs a
 *    bearer). One auth model per listener — a hook bearer never authorises an
 *    MCP path and vice versa.
 *
 * The logic itself is the shared `HookHandler` (`routes/hooks.ts`), the same
 * instance the main-port route uses.
 *
 * Started LAZILY, the first time a remote host's master needs its port: an
 * instance with no user-defined host never opens it.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { withModule } from '../logger.js';
import type { HookHandler } from './routes/hooks.js';

const log = withModule('hook-listener');

/** Hard cap on a hook POST body. */
export const HOOK_BODY_CAP_BYTES = 256 * 1024;
const HOOK_PATH = '/hooks/notification';

function send(res: ServerResponse, status: number, body: object | string): void {
  if (res.headersSent) return;
  res.statusCode = status;
  if (typeof body === 'string') {
    res.setHeader('Content-Type', 'text/plain');
    res.end(body);
  } else {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  }
}

export class HookListener {
  private _server: Server | null = null;
  private _starting: Promise<number> | null = null;
  private _port: number | null = null;

  constructor(
    private readonly handler: HookHandler,
    private readonly opts: { port?: number } = {},
  ) {}

  get port(): number | null {
    return this._port;
  }

  /** Bind (once) and resolve with the bound port. */
  ensureStarted(): Promise<number> {
    if (this._port !== null) return Promise.resolve(this._port);
    if (this._starting) return this._starting;
    this._starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        this._handle(req, res).catch((err) => {
          log.error({ event: 'hook_listener.handler_failed', error: err instanceof Error ? err.message : String(err) });
          send(res, 500, 'internal error');
        });
      });
      server.once('error', (err) => {
        this._starting = null;
        reject(err);
      });
      // Loopback only. NOT configurable — see the module header.
      server.listen(this.opts.port ?? 0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        if (addr.address !== '127.0.0.1') {
          server.close();
          this._starting = null;
          reject(new Error(`hook listener bound to ${addr.address}, refusing`));
          return;
        }
        server.removeAllListeners('error');
        server.on('error', (err) => log.error({ event: 'hook_listener.error', error: err.message }));
        this._server = server;
        this._port = addr.port;
        log.info({ event: 'hook_listener.listen', host: addr.address, port: addr.port });
        resolve(addr.port);
      });
    });
    return this._starting;
  }

  async stop(): Promise<void> {
    const s = this._server;
    this._server = null;
    this._port = null;
    this._starting = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  private async _handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method !== 'POST' || pathname !== HOOK_PATH) {
      // Drain nothing, say nothing.
      send(res, 404, 'not found');
      req.resume();
      return;
    }
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > HOOK_BODY_CAP_BYTES) {
      send(res, 413, { error: 'payload too large' });
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let tooBig = false;
    await new Promise<void>((resolve, reject) => {
      req.on('data', (c: Buffer) => {
        if (tooBig) return;
        total += c.length;
        if (total > HOOK_BODY_CAP_BYTES) {
          tooBig = true;
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve());
      req.on('error', reject);
    });
    if (tooBig) {
      send(res, 413, { error: 'payload too large' });
      return;
    }
    let body: unknown = {};
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        send(res, 400, { error: 'invalid JSON body' });
        return;
      }
    }
    const auth = req.headers.authorization ?? '';
    const out = await this.handler(body, auth);
    send(res, out.status, out.body);
  }
}
