import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  copyTreeSafeSync,
  createRegularFile,
  FileTooLargeError,
  NotRegularFileError,
  readRegularFile,
  readRegularFileSync,
  replaceRegularFile,
  replaceRegularFileSync,
} from './safe-fs.js';
import { FAST_MS, killFifoRescuers, plantFifo, timed, timedAsync } from './fifo.fixture.js';

let dir: string | undefined;

afterEach(() => {
  killFifoRescuers();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tmp(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-fs-'));
  return dir;
}

describe('safe-fs: a planted FIFO fails fast', () => {
  it('sync read', () => {
    const d = tmp();
    const f = path.join(d, 'config.toml');
    plantFifo(f);
    const r = timed(() => readRegularFileSync(f));
    expect(r.error).toBeInstanceOf(NotRegularFileError);
    expect(r.ms).toBeLessThan(FAST_MS);
  });

  it('async read (no libuv worker pinned)', async () => {
    const d = tmp();
    const f = path.join(d, 'host-marker');
    plantFifo(f);
    const r = await timedAsync(() => readRegularFile(f));
    expect(r.error).toBeInstanceOf(NotRegularFileError);
    expect(r.ms).toBeLessThan(FAST_MS);
  });

  it('sync replace removes the FIFO and writes a regular file', () => {
    const d = tmp();
    const f = path.join(d, 'mcp.json');
    plantFifo(f);
    const r = timed(() => replaceRegularFileSync(f, '{}\n', 0o600));
    expect(r.error).toBeUndefined();
    expect(r.ms).toBeLessThan(FAST_MS);
    expect(fs.lstatSync(f).isFile()).toBe(true);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(f, 'utf8')).toBe('{}\n');
  });

  it('async exclusive create refuses an existing FIFO at once', async () => {
    const d = tmp();
    const f = path.join(d, 'server-marker');
    plantFifo(f);
    const r = await timedAsync(() => createRegularFile(f, 'x', 0o600));
    expect((r.error as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(r.ms).toBeLessThan(FAST_MS);
    await replaceRegularFile(f, 'y', 0o600);
    expect(fs.readFileSync(f, 'utf8')).toBe('y');
  });

  it('never reads through a symlink, and caps the size', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'secret'), 'S');
    fs.symlinkSync(path.join(d, 'secret'), path.join(d, 'link'));
    expect(() => readRegularFileSync(path.join(d, 'link'))).toThrow(/ELOOP|symbolic/);
    fs.writeFileSync(path.join(d, 'big'), 'x'.repeat(100));
    expect(() => readRegularFileSync(path.join(d, 'big'), { maxBytes: 10 })).toThrow(FileTooLargeError);
    expect(readRegularFileSync(path.join(d, 'big'), { maxBytes: 100 })).toHaveLength(100);
  });

  it('copyTreeSafeSync keeps modes and links, and refuses a planted file in dest', () => {
    const d = tmp();
    const src = path.join(d, 'src');
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'bin', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'data.bin'), Buffer.from([0, 1, 2, 255]));
    fs.symlinkSync('data.bin', path.join(src, 'alias'));
    const dest = path.join(d, 'dest');
    copyTreeSafeSync(src, dest);
    expect(fs.statSync(path.join(dest, 'bin', 'run.sh')).mode & 0o777).toBe(0o755);
    expect([...fs.readFileSync(path.join(dest, 'data.bin'))]).toEqual([0, 1, 2, 255]);
    expect(fs.readlinkSync(path.join(dest, 'alias'))).toBe(path.join(src, 'data.bin'));

    // The host planted a FIFO where a file is about to be copied.
    const dest2 = path.join(d, 'dest2');
    fs.mkdirSync(path.join(dest2, 'bin'), { recursive: true });
    plantFifo(path.join(dest2, 'bin', 'run.sh'));
    const r = timed(() => {
      // Mimic the race: dest2 exists, so copy the children one by one.
      copyTreeSafeSync(path.join(src, 'bin', 'run.sh'), path.join(dest2, 'bin', 'run.sh'));
    });
    expect((r.error as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(r.ms).toBeLessThan(FAST_MS);
  });

  // root ignores directory permissions: the regression only shows as non-root.
  it.skipIf(process.getuid?.() === 0)('copyTreeSafeSync copies a read-only (0555) source tree as non-root', () => {
    const d = tmp();
    const src = path.join(d, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sub', 'a.txt'), 'A');
    fs.writeFileSync(path.join(src, 'top.txt'), 'T');
    fs.chmodSync(path.join(src, 'sub'), 0o555);
    fs.chmodSync(src, 0o555);
    const dest = path.join(d, 'dest');
    try {
      copyTreeSafeSync(src, dest);
      expect(fs.readFileSync(path.join(dest, 'sub', 'a.txt'), 'utf8')).toBe('A');
      expect(fs.readFileSync(path.join(dest, 'top.txt'), 'utf8')).toBe('T');
      // The source modes land once the contents are in.
      expect(fs.statSync(dest).mode & 0o777).toBe(0o555);
      expect(fs.statSync(path.join(dest, 'sub')).mode & 0o777).toBe(0o555);
    } finally {
      for (const p of [src, path.join(src, 'sub'), dest, path.join(dest, 'sub')]) {
        try {
          fs.chmodSync(p, 0o755);
        } catch {
          /* absent */
        }
      }
    }
  });
});
