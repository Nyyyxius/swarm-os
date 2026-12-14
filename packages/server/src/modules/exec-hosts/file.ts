/**
 * `<dataDir>/exec-hosts.json` — the user-defined execution hosts
 * (docs/internal/plans/plan_exec_hosts.md §4.1).
 *
 * WHY a file and not a table + CRUD API: adding a host already needs a key file
 * and a mount on the server — an operator action on the machine, not a UI
 * action. A file avoids the CRUD routes, the admin gating, and the risk of an
 * API field (`keyPath`) becoming an arbitrary-file reader. The UI lists hosts
 * read-only.
 *
 * Read LAZILY: every `read()` stats the file and re-parses it only when its
 * mtime (or size) changed. No watcher — the server runs 24/7 and an operator
 * editing the file must see it apply at the next spawn, without a restart, and
 * a stat per spawn is free next to an ssh round trip.
 *
 * An INVALID file never takes the hosts away: the last good version is kept and
 * the error is surfaced (`error`, shown by `GET /exec-hosts`). A typo while
 * editing must not turn every remote team into "unknown exec host" at its next
 * auto-resume. A MISSING file means "no user-defined host" (the common case).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { withModule } from '../../logger.js';

const log = withModule('exec-hosts.file');

/** File name under `dataDir`. */
export const EXEC_HOSTS_FILENAME = 'exec-hosts.json';

/**
 * Host ids end up in a Unix socket path (`ControlPath`, ~104 byte limit), a
 * file name (`known_hosts.<id>`) and DB rows, so they are short slugs. The
 * built-in id is reserved: it names the host synthesised from the env config.
 */
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

const absPath = z
  .string()
  .min(1)
  .refine((p) => path.isAbsolute(p), { message: 'must be an absolute path' })
  // Trailing slashes would make every prefix test (`p.startsWith(root + '/')`)
  // miss; normalise once here instead of at every comparison.
  .transform((p) => (p.length > 1 ? p.replace(/\/+$/, '') : p));

const port = z.number().int().min(1).max(65535);

const hostSchema = z
  .object({
    id: z
      .string()
      .regex(HOST_ID_RE, 'lowercase letters, digits and dashes, max 31 chars')
      .refine((id) => id !== 'builtin', { message: "'builtin' is reserved" }),
    /** Defaults to true. A disabled host refuses new sessions with an explicit error. */
    enabled: z.boolean().optional(),
    ssh: z.object({
      /** ssh destination, `user@host`. */
      // Never an option: a target starting with `-` would be parsed by ssh as
      // one (`-oProxyCommand=…` runs a local command as the server).
      target: z
        .string()
        .min(1)
        .regex(/^[^\s'"]+$/, 'no whitespace or quotes')
        .refine((t) => !t.startsWith('-'), { message: 'must not start with "-"' }),
      /** Private key, in THIS process' filesystem. */
      keyPath: absPath,
      port: port.optional(),
    }),
    /** Server-side mount point of the host's export (§4.2). */
    mount: absPath,
    /** The same directory as seen on the host. */
    hostRoot: absPath,
    /** Home of the agent account on the host; the CLI state dirs default under it. */
    home: absPath,
    /** Overrides of the host-side CLI state dirs (default `<home>/.claude`, …). */
    dirs: z
      .object({
        claude: absPath.optional(),
        codex: absPath.optional(),
        gemini: absPath.optional(),
      })
      .optional(),
    geminiAuthType: z.string().min(1).nullable().optional(),
    /**
     * Remote (host-side) ports of the two reverse forwards. Default: derived from
     * the instance name and the host id, so two instances sharing a host do not
     * collide by default; a collision still fails loudly (`tunnel-down: port in use`).
     */
    remotePorts: z.object({ mcp: port, hook: port }).optional(),
    maxAgents: z.number().int().min(1).nullable().optional(),
  })
  .strict();

const fileSchema = z
  .object({
    hosts: z.array(hostSchema),
  })
  .strict()
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    for (const [i, h] of f.hosts.entries()) {
      if (seen.has(h.id)) {
        ctx.addIssue({ code: 'custom', path: ['hosts', i, 'id'], message: `duplicate id '${h.id}'` });
      }
      seen.add(h.id);
      for (const [j, o] of f.hosts.entries()) {
        if (j >= i) break;
        if (nested(h.mount, o.mount) || nested(o.mount, h.mount)) {
          ctx.addIssue({
            code: 'custom',
            path: ['hosts', i, 'mount'],
            message: `overlaps the mount of '${o.id}'`,
          });
        }
      }
      if (h.remotePorts && h.remotePorts.mcp === h.remotePorts.hook) {
        ctx.addIssue({
          code: 'custom',
          path: ['hosts', i, 'remotePorts'],
          message: 'mcp and hook ports must differ',
        });
      }
    }
  });

export type ExecHostDefinition = z.output<typeof hostSchema>;

/** `child` is `parent` or lies under it. */
function nested(child: string, parent: string): boolean {
  return child === parent || parent === '/' || child.startsWith(parent + '/');
}

/**
 * Server roots a mount must stay clear of. A mount may sit UNDER
 * `workspaceRoot` (the documented layout for a built-in host of kind ssh,
 * §4.2), but never contain it, and never touch `dataDir` either way: the
 * server's own state (DB, keys, sockets) must not live on — or hide — a
 * filesystem another machine writes.
 */
export interface ReservedRoots {
  dataDir?: string | undefined;
  workspaceRoot?: string | undefined;
}

function reservedIssues(hosts: readonly ExecHostDefinition[], roots: ReservedRoots): string[] {
  const out: string[] = [];
  for (const [i, h] of hosts.entries()) {
    const at = `hosts.${i}.mount`;
    if (roots.dataDir && (nested(h.mount, roots.dataDir) || nested(roots.dataDir, h.mount))) {
      out.push(`${at}: overlaps the server's dataDir (${roots.dataDir})`);
    }
    if (roots.workspaceRoot && nested(roots.workspaceRoot, h.mount)) {
      out.push(`${at}: contains the server's workspaceRoot (${roots.workspaceRoot})`);
    }
  }
  return out;
}

/** Parse + validate a file body. Throws an `Error` whose message names every issue. */
export function parseExecHostsFile(raw: string, roots: ReservedRoots = {}): ExecHostDefinition[] {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const r = fileSchema.safeParse(json);
  if (!r.success) {
    const issues = r.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`invalid exec-hosts file: ${issues}`);
  }
  const reserved = reservedIssues(r.data.hosts, roots);
  if (reserved.length > 0) throw new Error(`invalid exec-hosts file: ${reserved.join('; ')}`);
  return r.data.hosts;
}

/** What the loader currently believes. */
export interface ExecHostsFileState {
  hosts: readonly ExecHostDefinition[];
  /** Last parse/read error, or `null` when the current file is valid (or absent). */
  error: string | null;
}

/**
 * Lazy, mtime-keyed reader of `<dataDir>/exec-hosts.json`.
 *
 * `stat` is injectable for the tests; production uses `fs.statSync` /
 * `fs.readFileSync`. The file lives in `dataDir` (local disk, never a host
 * mount), so these sync calls cannot block on a dead NFS server.
 */
export class ExecHostsFile {
  private _key: string | null = null;
  private _hosts: readonly ExecHostDefinition[] = [];
  private _error: string | null = null;

  constructor(
    readonly filePath: string,
    private readonly roots: ReservedRoots = {},
  ) {}

  read(): ExecHostsFileState {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Removing the file is a deliberate "no user host any more".
        if (this._key !== 'absent') {
          this._key = 'absent';
          this._hosts = [];
          this._error = null;
        }
        return { hosts: this._hosts, error: this._error };
      }
      this._error = `cannot stat ${this.filePath}: ${(err as Error).message}`;
      return { hosts: this._hosts, error: this._error };
    }
    // mtime alone misses two writes within the filesystem's timestamp
    // granularity; size makes that collision far less likely for a hand edit.
    const key = `${st.mtimeMs}:${st.size}`;
    if (key === this._key) return { hosts: this._hosts, error: this._error };
    this._key = key;
    try {
      const hosts = parseExecHostsFile(fs.readFileSync(this.filePath, 'utf8'), this.roots);
      this._hosts = hosts;
      this._error = null;
      log.info({ event: 'exec_hosts.loaded', count: hosts.length, ids: hosts.map((h) => h.id) });
    } catch (err) {
      // Keep the last good hosts — see the module header.
      this._error = err instanceof Error ? err.message : String(err);
      log.warn({ event: 'exec_hosts.invalid_file', path: this.filePath, error: this._error });
    }
    return { hosts: this._hosts, error: this._error };
  }
}
