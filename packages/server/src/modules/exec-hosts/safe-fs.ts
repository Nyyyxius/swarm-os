/**
 * File I/O that a hostile export cannot freeze (docs/internal/plans/plan_exec_hosts.md §4.2, §13).
 *
 * WHY: a user-defined host's account writes into the export the server
 * mounts. `nosymfollow` stops it from redirecting the server through a
 * symlink, but not from planting a SPECIAL file where the server expects one
 * of its own regular files:
 *
 *  - a FIFO on an NFS mount behaves as a server-local pipe. `open()` for
 *    reading blocks until a writer shows up, `open()` for writing until a
 *    reader does — and nobody on the server ever will. A SYNC open blocks the
 *    event loop forever (the whole instance freezes); an ASYNC one pins a
 *    libuv worker forever, and four of them exhaust the default pool, after
 *    which every `fs.promises` call, `dns.lookup` and zlib job in the process
 *    queues behind them.
 *  - a device node would let the host make the server read or write one of
 *    ITS devices (the mount must also be `nodev`, `mount-safety.ts`).
 *
 * Hence every server-side read or write of a file that may sit under a host
 * mount goes through here:
 *
 *  - `O_NONBLOCK` on every open: a FIFO opens at once for reading (and is
 *    then refused below) and fails with `ENXIO` for writing — no wait;
 *  - `O_NOFOLLOW`: never through a link in final position (redundant with
 *    `nosymfollow` on a host mount, but these helpers are also used on local
 *    per-session dirs, where a stale link must not redirect a write);
 *  - `fstat` on the OPENED fd, which must be a regular file — checking the
 *    path first (`lstat`) and opening it after leaves a window in which the
 *    host swaps a FIFO in;
 *  - writes create the file with `O_CREAT | O_EXCL` after removing the old
 *    one, so whatever the host plants in between makes the open fail
 *    (`EEXIST`) instead of being written through;
 *  - reads are capped, so a multi-GB file the host grows cannot exhaust the
 *    server's memory.
 *
 * `O_NONBLOCK` has no effect on regular files (a stalled soft mount still
 * costs its `timeo × retrans` — §4.2 deals with that through the health
 * guard), so these are drop-in for the plain `fs` calls they replace, and the
 * bytes written are identical (the built-in host's output stays frozen).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Default read cap: every file read this way is a small config / marker. */
export const SAFE_READ_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

const C = fs.constants;
const READ_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const CREATE_FLAGS = C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW | C.O_NONBLOCK;

/** Thrown when the path exists but is not a regular file (FIFO, device, socket, dir). */
export class NotRegularFileError extends Error {
  readonly code = 'ENOTREG';
  constructor(readonly file: string) {
    super(`${file} is not a regular file`);
    this.name = 'NotRegularFileError';
  }
}

/** Thrown when a read would exceed its cap. */
export class FileTooLargeError extends Error {
  readonly code = 'EFBIG';
  constructor(
    readonly file: string,
    readonly maxBytes: number,
  ) {
    super(`${file} is larger than ${maxBytes} bytes`);
    this.name = 'FileTooLargeError';
  }
}

function assertRegular(file: string, st: fs.Stats): void {
  if (!st.isFile()) throw new NotRegularFileError(file);
}

/**
 * Read a regular file, never blocking on a special file and never following a
 * link in final position. Throws like `fs.readFileSync` (`ENOENT`, `ELOOP`…),
 * plus `NotRegularFileError` / `FileTooLargeError`.
 */
export function readRegularFileSync(
  file: string,
  opts: { maxBytes?: number } = {},
): string {
  const max = opts.maxBytes ?? SAFE_READ_DEFAULT_MAX_BYTES;
  const fd = fs.openSync(file, READ_FLAGS);
  try {
    const st = fs.fstatSync(fd);
    assertRegular(file, st);
    if (st.size > max) throw new FileTooLargeError(file, max);
    // Read to EOF rather than trusting `st.size` (the host may still be
    // writing), but never past the cap.
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > max) throw new FileTooLargeError(file, max);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Async twin of `readRegularFileSync` (a libuv worker, never pinned by a FIFO). */
export async function readRegularFile(
  file: string,
  opts: { maxBytes?: number } = {},
): Promise<string> {
  const max = opts.maxBytes ?? SAFE_READ_DEFAULT_MAX_BYTES;
  const handle = await fs.promises.open(file, READ_FLAGS);
  try {
    const st = await handle.stat();
    assertRegular(file, st);
    if (st.size > max) throw new FileTooLargeError(file, max);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) throw new FileTooLargeError(file, max);
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Replace `file` with a NEW regular file holding `contents`, mode `mode`:
 * whatever was at the path (a regular file, a link, a FIFO…) is removed — `rm`
 * never follows nor opens — then the file is created exclusively, so anything
 * planted in between fails the call (`EEXIST`) instead of being written
 * through. The mode is set on the fd (`fchmod`): the `mode` of `open` is
 * masked by the umask.
 */
export function replaceRegularFileSync(
  file: string,
  contents: string | Uint8Array,
  mode: number,
): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* nothing to remove — or a directory the open below fails on anyway */
  }
  const fd = fs.openSync(file, CREATE_FLAGS, mode);
  try {
    // A fresh `O_EXCL` file is regular by construction; checked anyway so the
    // invariant does not rest on one flag.
    assertRegular(file, fs.fstatSync(fd));
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      /* best-effort, as the chmod it replaces */
    }
    const data = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : contents;
    let off = 0;
    while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
  } finally {
    fs.closeSync(fd);
  }
}

/** Async twin of `replaceRegularFileSync`. */
export async function replaceRegularFile(
  file: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  await fs.promises.rm(file, { force: true });
  await createRegularFile(file, contents, mode);
}

/** Create `file` exclusively (fails if anything is there) and write `contents`. */
export async function createRegularFile(
  file: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  const handle = await fs.promises.open(file, CREATE_FLAGS, mode);
  try {
    assertRegular(file, await handle.stat());
    try {
      await handle.chmod(mode);
    } catch {
      /* best-effort */
    }
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
}

/**
 * Recursive copy of a LOCAL, trusted tree `src` into `dest`, which may sit
 * under a host mount — the replacement of `fs.cpSync(src, dest, { recursive })`
 * for asset staging. `dest` must not exist (callers remove it first): every
 * directory is created with a plain `mkdir` and every file exclusively, so a
 * FIFO or link the host plants inside the tree while it is being copied fails
 * the copy instead of blocking it or redirecting it. File modes are kept (the
 * executable bit of a script asset matters); a symlink in `src` is recreated
 * as a link to the same resolved target, as `cpSync` does.
 */
export function copyTreeSafeSync(src: string, dest: string): void {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    fs.symlinkSync(path.isAbsolute(target) ? target : path.resolve(path.dirname(src), target), dest);
    return;
  }
  if (st.isDirectory()) {
    // Owner-writable while its contents are copied, the source mode only
    // afterwards (post-order): a read-only source dir (0555 — a read-only
    // mount, a packaged plugin) would otherwise make every create inside it
    // fail with EACCES for a non-root server.
    fs.mkdirSync(dest, { mode: 0o700 });
    for (const name of fs.readdirSync(src)) copyTreeSafeSync(path.join(src, name), path.join(dest, name));
    // fchmod through an fd that refuses a link swapped in meanwhile.
    const dfd = fs.openSync(dest, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fchmodSync(dfd, st.mode & 0o7777);
    } finally {
      fs.closeSync(dfd);
    }
    return;
  }
  if (!st.isFile()) return; // sockets / FIFOs in a source tree are never assets
  // `src` is the server's own local tree: a plain read is fine there. Only the
  // destination side can be hostile.
  const fd = fs.openSync(dest, CREATE_FLAGS, st.mode & 0o7777);
  try {
    try {
      fs.fchmodSync(fd, st.mode & 0o7777);
    } catch {
      /* best-effort */
    }
    const data = fs.readFileSync(src);
    let off = 0;
    while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
  } finally {
    fs.closeSync(fd);
  }
}
