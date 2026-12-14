/**
 * `buildHookCommand` — the hook URL contract.
 *
 * The quoting of the command itself is pinned byte-for-byte in
 * `claude.test.ts` / `gemini.test.ts` / `codex.test.ts`; here we pin the URL
 * selection logic added for the ssh transport (docs/monitoring-agents.md):
 * the hook curl runs on the AGENT'S host, so `config.hookUrl` must be able to
 * redirect it away from the container-internal loopback port.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  buildHookCommand,
  buildNotificationHookCommand,
  linkSharedState,
} from './session-config.js';

const BASE = {
  orchestratorId: 'orch-1',
  sessionId: 'sess-1',
  hookToken: 'tok-1',
  mainHttpPort: 8787,
};

describe('buildHookCommand — hook URL selection', () => {
  it('defaults to the container-internal loopback port (historical behaviour)', () => {
    const cmd = buildHookCommand({ ...BASE, kind: 'session.transcript' });
    expect(cmd).toContain("'http://127.0.0.1:8787/hooks/notification'");
  });

  it('uses hookUrl verbatim when set (ssh transport: host-mapped port)', () => {
    const cmd = buildHookCommand({
      ...BASE,
      kind: 'session.transcript',
      hookUrl: 'http://127.0.0.1:8789',
    });
    expect(cmd).toContain("'http://127.0.0.1:8789/hooks/notification'");
    expect(cmd).not.toContain('127.0.0.1:8787');
  });

  it('strips trailing slashes off hookUrl instead of doubling them', () => {
    const cmd = buildHookCommand({
      ...BASE,
      kind: 'session.waiting',
      hookUrl: 'http://127.0.0.1:8789//',
    });
    expect(cmd).toContain("'http://127.0.0.1:8789/hooks/notification'");
  });

  it('buildNotificationHookCommand honours hookUrl too (waiting hooks share the URL)', () => {
    const cmd = buildNotificationHookCommand({ ...BASE, hookUrl: 'http://127.0.0.1:8093' });
    expect(cmd).toContain("'http://127.0.0.1:8093/hooks/notification'");
  });
});

describe('linkSharedState — Windows host target', () => {
  it('writes a manifest for the host launcher instead of container symlinks, merging repeated calls', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-links-'));
    try {
      const errors: unknown[] = [];
      linkSharedState({
        targetRoot: 'C:/Users/me/.claude',
        configDir: dir,
        entries: ['.credentials.json', 'projects'],
        existsCheck: false,
        onError: (e) => errors.push(e),
      });
      linkSharedState({
        targetRoot: 'C:/Users/me/.claude',
        configDir: dir,
        entries: ['projects', 'todos'],
        existsCheck: false,
        onError: (e) => errors.push(e),
      });
      expect(errors).toEqual([]);
      expect(fs.readdirSync(dir)).toEqual(['.swarm-os-links.json']);
      const file = path.join(dir, '.swarm-os-links.json');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
        links: [
          { name: '.credentials.json', target: 'C:/Users/me/.claude/.credentials.json' },
          { name: 'projects', target: 'C:/Users/me/.claude/projects' },
          { name: 'todos', target: 'C:/Users/me/.claude/todos' },
        ],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still makes real symlinks for a POSIX target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-links-'));
    try {
      linkSharedState({
        targetRoot: '/home/u/.claude',
        configDir: dir,
        entries: ['.credentials.json'],
        existsCheck: false,
        onError: () => undefined,
      });
      expect(fs.readlinkSync(path.join(dir, '.credentials.json'))).toBe('/home/u/.claude/.credentials.json');
      expect(fs.existsSync(path.join(dir, '.swarm-os-links.json'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
