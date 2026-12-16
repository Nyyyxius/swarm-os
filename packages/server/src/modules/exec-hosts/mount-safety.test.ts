import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkExportTopDirs, checkMountOptions, mountFor, parseMountInfo } from './mount-safety.js';

const TABLE = [
  '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
  '90 22 0:50 / /mnt/swarm\\040exec rw,nosuid,nodev,nosymfollow,noatime shared:2 - nfs4 h:/srv/x rw,vers=4.2',
  '91 22 0:51 / /mnt/plain rw,noatime shared:3 - nfs4 h:/srv/y rw',
  '92 91 0:52 / /mnt/plain rw,nosuid,nodev,nosymfollow shared:4 - nfs4 h:/srv/z rw',
  '93 22 0:53 / /mnt/later rw,nosuid,nodev,nosymfollow shared:5 - nfs4 h:/srv/w rw',
  '94 22 0:54 / /mnt/later rw,nosuid,nodev shared:6 - nfs4 h:/srv/w rw',
  '95 22 0:55 / /mnt/nodev rw,nosuid,nosymfollow shared:7 - nfs4 h:/srv/v rw',
  // A child mount, then a mount over its PARENT made afterwards: hidden.
  '96 22 0:56 / /mnt/stack rw shared:8 - tmpfs t rw',
  '97 96 0:57 / /mnt/stack/dev2 rw,nosuid,nodev,nosymfollow shared:9 - nfs4 h:/srv/u rw',
  '98 96 0:58 / /mnt/stack rw shared:10 - tmpfs t rw',
  // …and a child mounted on that new parent is visible again.
  '99 98 0:59 / /mnt/stack/dev3 rw,nosuid,nodev,nosymfollow shared:11 - nfs4 h:/srv/t rw',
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

  it('a mount over a parent made after the child hides the child', () => {
    const e = parseMountInfo(TABLE);
    expect(mountFor('/mnt/stack/dev2', e)?.id).toBe(98);
    expect(mountFor('/mnt/stack/dev2/runtime', e)?.id).toBe(98);
    expect(mountFor('/mnt/stack/dev3', e)?.id).toBe(99);
    expect(checkMountOptions('/mnt/stack/dev2', TABLE)).toMatch(/mount-unsafe/);
    expect(checkMountOptions('/mnt/stack/dev3', TABLE)).toBeNull();
  });

  it('requires a dedicated mount with nosymfollow, nodev and nosuid', () => {
    expect(checkMountOptions('/mnt/swarm exec', TABLE)).toBeNull();
    expect(checkMountOptions('/mnt/plain', TABLE)).toBeNull();
    expect(checkMountOptions('/mnt/later', TABLE)).toMatch(/without nosymfollow/);
    expect(checkMountOptions('/mnt/nodev', TABLE)).toMatch(/without nodev$/);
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
