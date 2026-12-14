/**
 * Mount safety of a user-defined host's export (docs/internal/plans/plan_exec_hosts.md §4.2).
 *
 * WHY: the export is written by the HOST account too, and a remote host is
 * "full code execution as that account". Without a guard, that account can
 * plant a symlink anywhere in its export — `runtime/seed/claude.json` pointing
 * at a server-readable secret (the server would copy it back into the export),
 * `runtime/claude/sessions/<id>` pointing at a server directory (the server
 * would write a session config — with an MCP server list — there), a
 * `workspace/<dir>` pointing at `/data/plugins` (the asset staging would
 * `rm -r` + copy into it). Every such path is resolved by the SERVER, in the
 * server's namespace.
 *
 * The fix is one mount option: `nosymfollow`. The kernel then refuses to
 * follow ANY symlink during path resolution on that mount (ELOOP), for every
 * server-side call at once, while the symlinks the server itself creates there
 * (the per-session links to the host's `~/.claude`, which only the host
 * resolves) are still created, listed and deleted normally — `symlink`,
 * `lstat`, `readlink`, `unlink` and `rm -r` never follow. The server never
 * READS through a link under a mount: the session files it reads back
 * (`.claude.json`, `settings.json`, `config.toml`) are regular files it wrote.
 *
 * `nodev` and `nosuid` are required alongside it (a device node or setuid
 * binary planted in the export means nothing on the server side then). No
 * mount option covers FIFOs: every server-side open under a mount goes
 * through `safe-fs.ts` instead.
 *
 * Checked from `/proc/self/mountinfo` (a local pseudo-file: never blocks on a
 * dead export), so a missing option marks the host `down` with a reason before
 * anything touches the mount. Defence in depth: the top-level directories of
 * the export must be real directories (`lstat`, async and bounded).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface MountInfoEntry {
  /** Field 1: this mount's id. */
  id: number;
  /** Field 2: the id of the mount it sits on. */
  parentId: number;
  mountPoint: string;
  /** Per-mount options (field 6): `rw`, `nosymfollow`, `noatime`, … */
  options: string[];
  fsType: string;
}

/** Undo the octal escapes of `/proc/self/mountinfo` (`\040` = space, …). */
function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));
}

/** Parse `/proc/self/mountinfo`. Malformed lines are skipped. Pure. */
export function parseMountInfo(text: string): MountInfoEntry[] {
  const out: MountInfoEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    const fields = line.split(' ');
    const sep = fields.indexOf('-');
    if (fields.length < 7 || sep < 6) continue;
    out.push({
      id: Number(fields[0]),
      parentId: Number(fields[1]),
      mountPoint: unescapeMountField(fields[4] as string),
      options: (fields[5] as string).split(','),
      fsType: fields[sep + 1] ?? '',
    });
  }
  return out;
}

/**
 * The mount `p` lives on. Entries are in mount order: a later entry at the
 * same point shadows an earlier one, and a deeper mount point wins over its
 * ancestors — UNLESS the ancestor was mounted afterwards ON TOP of it (a mount
 * over `/mnt` made after `/mnt/dev2` hides `/mnt/dev2` entirely: the path now
 * resolves into the new `/mnt`). A deeper entry mounted on that later
 * ancestor (its `parentId`) is visible again and wins as usual.
 */
export function mountFor(p: string, entries: readonly MountInfoEntry[]): MountInfoEntry | null {
  let best: MountInfoEntry | null = null;
  for (const e of entries) {
    const mp = e.mountPoint;
    const covers = mp === '/' || p === mp || p.startsWith(mp + '/');
    if (!covers) continue;
    if (!best || mp.length >= best.mountPoint.length) {
      best = e;
      continue;
    }
    // `e` is a shallower mount made after `best`: it hides `best` unless
    // `best` was mounted on it (impossible in mount order, but cheap to rule
    // out for a namespace whose table is not in order).
    if (best.parentId !== e.id) best = e;
  }
  return best;
}

/** Per-mount options the export must carry (`/proc/self/mountinfo` field 6). */
export const REQUIRED_MOUNT_OPTIONS = ['nosymfollow', 'nodev', 'nosuid'] as const;

/**
 * `null` when `mount` is on its own mount with `REQUIRED_MOUNT_OPTIONS`, else the reason
 * the host must not be used. Pure over the mountinfo text.
 */
export function checkMountOptions(mount: string, mountInfoText: string): string | null {
  const entry = mountFor(mount, parseMountInfo(mountInfoText));
  if (!entry || entry.mountPoint === '/') {
    return `mount-unsafe: nothing is mounted at ${mount}`;
  }
  // nosymfollow: no server-side path resolution through a host's link.
  // nodev: a device node the host plants is not a device for the server.
  // nosuid: a setuid binary on the export gains nothing on the server side.
  // (FIFOs are not covered by any option: `safe-fs.ts` handles those.)
  const missing = REQUIRED_MOUNT_OPTIONS.filter((o) => !entry.options.includes(o));
  if (missing.length > 0) {
    return `mount-unsafe: ${entry.mountPoint} is mounted without ${missing.join(',')}`;
  }
  return null;
}

export type MountInfoReader = () => string;

export const readProcMountInfo: MountInfoReader = () => fs.readFileSync('/proc/self/mountinfo', 'utf8');

/** Top-level paths of the export that must be real directories when they exist. */
export function exportTopDirs(mount: string): string[] {
  const rt = path.join(mount, 'runtime');
  return [
    mount,
    path.join(mount, 'workspace'),
    rt,
    path.join(rt, 'claude'),
    path.join(rt, 'claude', 'sessions'),
    path.join(rt, 'mcp'),
    path.join(rt, 'seed'),
    path.join(rt, 'pids'),
    path.join(rt, '.health'),
  ];
}

/**
 * Race an async fs operation against a deadline. On a stalled soft mount the
 * operation keeps a libuv worker busy until EIO, but the EVENT LOOP is free —
 * which is the whole point of doing mount I/O asynchronously here.
 */
export function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * `null` when every existing top-level dir of the export is a real directory,
 * else the reason. A missing one is fine: the server creates it with `mkdir`,
 * which never follows a link.
 */
export async function checkExportTopDirs(mount: string, timeoutMs = 5_000): Promise<string | null> {
  for (const p of exportTopDirs(mount)) {
    let st: fs.Stats;
    try {
      st = await withDeadline(fs.promises.lstat(p), timeoutMs, `lstat ${p}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && p !== mount) continue;
      return `mount-unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!st.isDirectory()) {
      return `mount-unsafe: ${p} is not a real directory`;
    }
  }
  return null;
}
