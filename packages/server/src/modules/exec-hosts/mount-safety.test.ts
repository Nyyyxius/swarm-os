import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkExportTopDirs, checkMountOptions, mountFor, parseMountInfo } from './mount-safety.js';

const TABLE = [
  '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
  '90 22 0:50 / /mnt/swarm\\040exec rw,nosymfollow,noatime shared:2 - nfs4 h:/srv/x rw,vers=4.2',
  '91 22 0:51 / /mnt/plain rw,noatime shared:3 - nfs4 h:/srv/y rw',
  '92 91 0:52 / /mnt/plain rw,nosymfollow shared:4 - nfs4 h:/srv/z rw',
  '93 22 0:53 / /mnt/later rw,nosymfollow shared:5 - nfs4 h:/srv/w rw',
  '94 22 0:54 / /mnt/later rw shared:6 - nfs4 h:/srv/w rw',
].join('\n');

describe('mount table', () => {
  it('parses mount points (octal escapes) and options', () => {
    const e = parseMountInfo(TABLE);
    expect(e[1]).toMatchObject({ mountPoint: '/mnt/swarm exec', fsType: 'nfs4' });
    expect(e[1]?.options).toContain('nosymfollow');
  });

  it('picks the longest covering mount, the last one on a tie', () => {
    const e = parseMountInfo(TABLE);
    expect(mountFor('/mnt/swarm exec/runtime', e)?.mountPoint).toBe('/mnt/swarm exec');
    expect(mountFor('/elsewhere', e)?.mountPoint).toBe('/');
    expect(mountFor('/mnt/plain', e)?.options).toContain('nosymfollow');
    expect(mountFor('/mnt/later', e)?.options).not.toContain('nosymfollow');
  });

  it('requires a dedicated mount with nosymfollow (B1)', () => {
    expect(checkMountOptions('/mnt/swarm exec', TABLE)).toBeNull();
    expect(checkMountOptions('/mnt/plain', TABLE)).toBeNull();
    expect(checkMountOptions('/mnt/later', TABLE)).toMatch(/without nosymfollow/);
    expect(checkMountOptions('/mnt/nothing', TABLE)).toMatch(/nothing is mounted/);
  });
});

describe('checkExportTopDirs', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('accepts real (or missing) dirs, refuses a planted link', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
    const mount = path.join(dir, 'mnt');
    fs.mkdirSync(path.join(mount, 'runtime', 'claude'), { recursive: true });
    expect(await checkExportTopDirs(mount)).toBeNull();
    fs.symlinkSync(path.join(dir, 'server-secrets'), path.join(mount, 'runtime', 'seed'));
    expect(await checkExportTopDirs(mount)).toMatch(/runtime\/seed is not a real directory/);
    expect(await checkExportTopDirs(path.join(dir, 'absent'))).toMatch(/mount-unavailable/);
  });
});
