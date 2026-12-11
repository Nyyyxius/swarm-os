import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExecHostsFile, parseExecHostsFile } from './file.js';

const HOST = {
  id: 'exec-1',
  ssh: { target: 'agent@exec-1', keyPath: '/keys/exec-1' },
  mount: '/mnt/exec-1/',
  hostRoot: '/srv/swarm-exec',
  home: '/home/agent',
};

describe('parseExecHostsFile', () => {
  it('accepts a minimal host and normalises trailing slashes', () => {
    const [h] = parseExecHostsFile(JSON.stringify({ hosts: [HOST] }));
    expect(h?.mount).toBe('/mnt/exec-1');
    expect(h?.ssh.port).toBeUndefined();
  });

  it.each([
    ['reserved id', { ...HOST, id: 'builtin' }, "'builtin' is reserved"],
    ['bad id', { ...HOST, id: 'Exec_1' }, 'hosts.0.id'],
    ['relative mount', { ...HOST, mount: 'mnt/x' }, 'absolute path'],
    ['relative key', { ...HOST, ssh: { ...HOST.ssh, keyPath: 'k' } }, 'absolute path'],
    ['target with a space', { ...HOST, ssh: { ...HOST.ssh, target: 'a b' } }, 'hosts.0.ssh.target'],
    ['unknown field', { ...HOST, keyPathh: '/x' }, 'hosts.0'],
    ['same ports', { ...HOST, remotePorts: { mcp: 20000, hook: 20000 } }, 'must differ'],
    ['target as an option', { ...HOST, ssh: { ...HOST.ssh, target: '-oProxyCommand=x' } }, 'must not start with "-"'],
  ])('rejects %s', (_label, host, msg) => {
    expect(() => parseExecHostsFile(JSON.stringify({ hosts: [host] }))).toThrow(msg);
  });

  it('rejects overlapping mounts and mounts over the server roots (m3)', () => {
    const nested = { ...HOST, id: 'exec-2', mount: '/mnt/exec-1/sub' };
    expect(() => parseExecHostsFile(JSON.stringify({ hosts: [HOST, nested] }))).toThrow(
      "overlaps the mount of 'exec-1'",
    );
    const body = JSON.stringify({ hosts: [{ ...HOST, mount: '/data/mnt' }] });
    expect(() => parseExecHostsFile(body, { dataDir: '/data' })).toThrow("overlaps the server's dataDir");
    const over = JSON.stringify({ hosts: [{ ...HOST, mount: '/srv' }] });
    expect(() => parseExecHostsFile(over, { workspaceRoot: '/srv/ws' })).toThrow('contains the server');
    // Under the workspace root is allowed (built-in ssh layout, §4.2).
    const under = JSON.stringify({ hosts: [{ ...HOST, mount: '/srv/ws/exec-1' }] });
    expect(parseExecHostsFile(under, { workspaceRoot: '/srv/ws', dataDir: '/data' })).toHaveLength(1);
  });

  it('rejects duplicate ids and invalid JSON', () => {
    expect(() => parseExecHostsFile(JSON.stringify({ hosts: [HOST, HOST] }))).toThrow('duplicate id');
    expect(() =>
      parseExecHostsFile(JSON.stringify({ hosts: [HOST, { ...HOST, id: 'exec-2', mount: '/mnt/e2' }] })),
    ).not.toThrow();
    expect(() => parseExecHostsFile('{')).toThrow('invalid JSON');
  });
});

describe('ExecHostsFile (lazy, last good)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eh-'));
    file = path.join(dir, 'exec-hosts.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (body: string, mtimeS: number): void => {
    fs.writeFileSync(file, body);
    fs.utimesSync(file, mtimeS, mtimeS);
  };

  it('absent file = no host, no error', () => {
    expect(new ExecHostsFile(file).read()).toEqual({ hosts: [], error: null });
  });

  it('re-reads on change, keeps the last good hosts on an invalid edit', () => {
    const f = new ExecHostsFile(file);
    write(JSON.stringify({ hosts: [HOST] }), 1000);
    expect(f.read().hosts.map((h) => h.id)).toEqual(['exec-1']);

    write('{ not json', 2000);
    const bad = f.read();
    expect(bad.hosts.map((h) => h.id)).toEqual(['exec-1']);
    expect(bad.error).toMatch(/invalid JSON/);

    write(JSON.stringify({ hosts: [{ ...HOST, id: 'exec-2' }] }), 3000);
    expect(f.read()).toMatchObject({ error: null, hosts: [{ id: 'exec-2' }] });

    fs.rmSync(file);
    expect(f.read()).toEqual({ hosts: [], error: null });
  });

  it('does not re-parse an unchanged file (same object back)', () => {
    const f = new ExecHostsFile(file);
    write(JSON.stringify({ hosts: [HOST] }), 1000);
    const a = f.read().hosts;
    expect(f.read().hosts).toBe(a);
  });
});
