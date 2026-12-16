import { describe, it, expect } from 'vitest';
import type { Config } from '../../config.js';
import {
  BUILTIN_EXEC_HOST_ID,
  ExecHostConfigError,
  ExecHostRegistry,
  builtinExecHost,
  hookUrlFor,
  mcpEndpointFor,
  pathMapperFor,
  requireAgentExecHost,
  sessionRuntimeFor,
  translatePathForHost,
  tryBuiltinExecHost,
} from './index.js';
import { IDENTITY_PATH_MAPPER } from '../providers/types.js';

function cfg(over: Partial<Config> = {}): Config {
  return {
    agentTransport: 'local',
    sshTarget: null,
    sshKey: '/host-ssh/id_ed25519',
    sshPort: 22,
    dataDir: '/data',
    hostDataDir: null,
    workspaceRoot: '/workspace',
    hostWorkspaceRoot: null,
    hostClaudeDir: '/home/u/.claude',
    hostCodexDir: '/home/u/.codex',
    hostGeminiDir: '/home/u/.gemini',
    hostOpencodeDir: '/home/u/.opencode',
    geminiAuthType: null,
    claudeRuntimeDir: '/data/.claude-runtime',
    mcpRuntimeDir: '/tmp/swarm-os',
    claudeSourceDir: '/claude-source',
    claudeJsonSource: null,
    hookUrl: 'http://127.0.0.1:8787',
    mcpPort: 8788,
    ...over,
  } as unknown as Config;
}

const SSH: Partial<Config> = {
  agentTransport: 'ssh',
  sshTarget: 'ubuntu@host.docker.internal',
  sshPort: 2222,
  hostDataDir: '/home/u/data',
  hostWorkspaceRoot: '/home/u/projects',
  mcpRuntimeDir: '/data/mcp-runtime',
  hookUrl: 'http://127.0.0.1:8789',
};

describe('builtinExecHost', () => {
  it('local: every value is the Config field it replaces', () => {
    const h = builtinExecHost(cfg());
    expect(h).toEqual({
      id: BUILTIN_EXEC_HOST_ID,
      kind: 'local',
      os: 'posix',
      ssh: null,
      paths: null,
      dirs: {
        claude: '/home/u/.claude',
        codex: '/home/u/.codex',
        gemini: '/home/u/.gemini',
        opencode: '/home/u/.opencode',
      },
      geminiAuthType: null,
      runtime: {
        claudeRuntimeDir: '/data/.claude-runtime',
        mcpRuntimeDir: '/tmp/swarm-os',
        claudeSourceDir: '/claude-source',
        claudeJsonSource: null,
      },
      hookUrl: 'http://127.0.0.1:8787',
      mcp: { host: '127.0.0.1', port: 8788 },
      enabled: true,
      maxAgents: null,
    });
    expect(pathMapperFor(h)).toBe(IDENTITY_PATH_MAPPER);
    expect(hookUrlFor(h)).toBe('http://127.0.0.1:8787');
    expect(mcpEndpointFor(h)).toEqual({ host: '127.0.0.1', port: 8788 });
    expect(sessionRuntimeFor(h).mcpRuntimeDir).toBe('/tmp/swarm-os');
  });

  it('os: windows only for the ssh built-in host of a Windows host; user hosts are posix', () => {
    expect(builtinExecHost(cfg({ hostOs: 'windows' } as never)).os).toBe('posix');
    expect(
      builtinExecHost(cfg({ agentTransport: 'ssh', sshTarget: 'me@h', hostOs: 'windows' } as never)).os,
    ).toBe('windows');
    expect(builtinExecHost(cfg({ agentTransport: 'ssh', sshTarget: 'me@h' } as never)).os).toBe('posix');
  });

  it('ssh: endpoint + both path roots, mapped exactly like the old bundle', () => {
    const h = builtinExecHost(cfg(SSH));
    expect(h.kind).toBe('ssh');
    expect(h.ssh).toEqual({
      target: 'ubuntu@host.docker.internal',
      keyPath: '/host-ssh/id_ed25519',
      port: 2222,
    });
    const m = pathMapperFor(h);
    expect(m.data('/data/.claude-runtime/sessions/s1')).toBe(
      '/home/u/data/.claude-runtime/sessions/s1',
    );
    expect(m.workspace('/workspace/proj')).toBe('/home/u/projects/proj');
    // The two roots are NOT interchangeable: a workspace path through `data`
    // passes through unchanged (the historical `toHostPath` behaviour).
    expect(m.data('/workspace/proj')).toBe('/workspace/proj');
    expect(hookUrlFor(h)).toBe('http://127.0.0.1:8789');
  });

  it('ssh without a target is an error, never a local host', () => {
    expect(() => builtinExecHost(cfg({ ...SSH, sshTarget: null }))).toThrow(ExecHostConfigError);
    expect(() => builtinExecHost(cfg({ ...SSH, sshTarget: null }))).toThrow(/sshTarget/);
    expect(tryBuiltinExecHost(cfg({ ...SSH, sshTarget: null }))).toBeNull();
  });

  it('ssh without a path root can probe but cannot host an agent', () => {
    const h = builtinExecHost(cfg({ ...SSH, hostWorkspaceRoot: null }));
    expect(h.kind).toBe('ssh');
    expect(() => requireAgentExecHost(h)).toThrow(/hostWorkspaceRoot.*refusing to fall back/);
    expect(() => pathMapperFor(h)).toThrow(ExecHostConfigError);
    // Instance-level translation keeps the old per-root pass-through.
    expect(translatePathForHost(h, '/data/x')).toBe('/home/u/data/x');
    expect(translatePathForHost(h, '/workspace/x')).toBe('/workspace/x');
  });

  it('leaves unset state dirs undefined so adapters keep their own value', () => {
    const partial = { agentTransport: 'local' } as unknown as Config;
    const h = builtinExecHost(partial);
    expect(h.dirs.codex).toBeUndefined();
    expect(h.geminiAuthType).toBeUndefined();
  });
});

describe('translatePathForHost', () => {
  const h = builtinExecHost(cfg(SSH));
  it('maps workspace, then data, and passes anything else through', () => {
    expect(translatePathForHost(h, '/workspace')).toBe('/home/u/projects');
    expect(translatePathForHost(h, '/workspace/a/b')).toBe('/home/u/projects/a/b');
    expect(translatePathForHost(h, '/data/plugins/x')).toBe('/home/u/data/plugins/x');
    expect(translatePathForHost(h, '/etc/nginx')).toBe('/etc/nginx');
    expect(translatePathForHost(h, '/workspace-other/x')).toBe('/workspace-other/x');
  });
  it('is the identity on a local host', () => {
    expect(translatePathForHost(builtinExecHost(cfg()), '/workspace/a')).toBe('/workspace/a');
  });
});

describe('ExecHostRegistry', () => {
  it('holds only the built-in host', () => {
    const r = new ExecHostRegistry(cfg());
    expect(r.list().map((h) => h.id)).toEqual([BUILTIN_EXEC_HOST_ID]);
    expect(r.require(null)).toBe(r.builtin);
    expect(r.require(BUILTIN_EXEC_HOST_ID)).toBe(r.builtin);
    expect(r.get('elsewhere')).toBeUndefined();
  });

  it('an unknown host is an error, not a fallback', () => {
    const r = new ExecHostRegistry(cfg());
    expect(() => r.require('elsewhere')).toThrow(/exec host 'elsewhere' is misconfigured: unknown/);
  });

  it('builds the built-in host lazily, so a bad config fails at use, not construction', () => {
    const r = new ExecHostRegistry(cfg({ ...SSH, sshTarget: null }));
    expect(() => r.builtin).toThrow(ExecHostConfigError);
  });
});

// ---------------------------------------------------------------------------
// Lot 2 — user-defined hosts
// ---------------------------------------------------------------------------

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import {
  ExecHostUnavailableError,
  deriveHostHookToken,
  hookTokenFor,
  isRemoteExecHost,
  resolveExecHostId,
  userExecHost,
} from './index.js';

const DEF = {
  id: 'exec-1',
  ssh: { target: 'agent@exec-1', keyPath: '/keys/exec-1', port: 2222 },
  mount: '/mnt/exec-1',
  hostRoot: '/srv/swarm-exec',
  home: '/home/agent',
  remotePorts: { mcp: 20010, hook: 20011 },
};

function remoteCfg(dataDir: string): Config {
  return cfg({ dataDir, hookToken: 'instance-token', projectName: 'prod' } as Partial<Config>);
}

describe('userExecHost', () => {
  it('maps the export, runtime roots and callback endpoints from the definition', () => {
    const h = userExecHost(DEF, remoteCfg('/data'));
    expect(isRemoteExecHost(h)).toBe(true);
    expect(h.paths).toEqual({
      dataDir: '/mnt/exec-1/runtime',
      hostDataDir: '/srv/swarm-exec/runtime',
      workspaceRoot: '/mnt/exec-1/workspace',
      hostWorkspaceRoot: '/srv/swarm-exec/workspace',
    });
    expect(h.runtime).toEqual({
      claudeRuntimeDir: '/mnt/exec-1/runtime/claude',
      mcpRuntimeDir: '/mnt/exec-1/runtime/mcp',
      claudeSourceDir: '/mnt/exec-1/runtime/seed/claude',
      claudeJsonSource: '/mnt/exec-1/runtime/seed/claude.json',
    });
    expect(h.dirs).toEqual({
      claude: '/home/agent/.claude',
      codex: '/home/agent/.codex',
      gemini: '/home/agent/.gemini',
      opencode: null,
    });
    expect(hookUrlFor(h)).toBe('http://127.0.0.1:20011');
    expect(mcpEndpointFor(h)).toEqual({ host: '127.0.0.1', port: 20010 });
    expect(h.remote.controlPath).toBe('/data/s/exec-1.sock');
    expect(h.remote.knownHostsPath).toBe('/data/ssh/known_hosts.exec-1');
    // Path mapper: the export both ways.
    const m = pathMapperFor(h);
    expect(m.workspace('/mnt/exec-1/workspace/repo')).toBe('/srv/swarm-exec/workspace/repo');
    expect(m.data('/mnt/exec-1/runtime/claude/sessions/s1')).toBe(
      '/srv/swarm-exec/runtime/claude/sessions/s1',
    );
  });

  it('derives a per-host hook token from the instance token', () => {
    const h = userExecHost(DEF, remoteCfg('/data'));
    expect(h.remote.hookToken).toBe(deriveHostHookToken('instance-token', 'exec-1'));
    expect(h.remote.hookToken).not.toBe('instance-token');
    expect(deriveHostHookToken('instance-token', 'exec-2')).not.toBe(h.remote.hookToken);
    expect(hookTokenFor(h, { hookToken: 'instance-token' })).toBe(h.remote.hookToken);
    expect(hookTokenFor(builtinExecHost(cfg()), { hookToken: 'instance-token' })).toBe(
      'instance-token',
    );
  });
});

describe('resolveExecHostId', () => {
  it('session > team > role > builtin, empty strings ignored', () => {
    expect(resolveExecHostId({})).toBe(BUILTIN_EXEC_HOST_ID);
    expect(resolveExecHostId({ role: 'r' })).toBe('r');
    expect(resolveExecHostId({ team: 't', role: 'r' })).toBe('t');
    expect(resolveExecHostId({ session: 's', team: 't', role: 'r' })).toBe('s');
    expect(resolveExecHostId({ session: '', team: null, role: 'r' })).toBe('r');
  });
});

describe('ExecHostRegistry with exec-hosts.json', () => {
  function registryWith(hosts: unknown[]): { reg: ExecHostRegistry; dir: string } {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ehr-'));
    fs.writeFileSync(nodePath.join(dir, 'exec-hosts.json'), JSON.stringify({ hosts }));
    return { reg: new ExecHostRegistry(remoteCfg(dir)), dir };
  }

  it('lists builtin + file hosts; unknown and disabled hosts are errors', () => {
    const { reg, dir } = registryWith([DEF, { ...DEF, id: 'off', enabled: false, mount: '/mnt/off' }]);
    expect(reg.list().map((h) => h.id)).toEqual(['builtin', 'exec-1', 'off']);
    expect(reg.require('exec-1').id).toBe('exec-1');
    expect(() => reg.require('nope')).toThrow(ExecHostConfigError);
    expect(() => reg.require('off')).toThrow(/disabled/);
    expect(reg.require(null).id).toBe(BUILTIN_EXEC_HOST_ID);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('maps hook tokens to their host', () => {
    const { reg, dir } = registryWith([DEF]);
    const h = reg.require('exec-1');
    expect(reg.hostIdForHookToken('instance-token')).toBe(BUILTIN_EXEC_HOST_ID);
    expect(reg.hostIdForHookToken(deriveHostHookToken('instance-token', 'exec-1'))).toBe('exec-1');
    expect(reg.hostIdForHookToken('forged')).toBeNull();
    expect(isRemoteExecHost(h)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fail-fast guard: a path under a mount of a host that is not ok throws, without I/O', () => {
    const { reg, dir } = registryWith([DEF]);
    const h = reg.require('exec-1');
    expect(reg.health('exec-1').state).toBe('unknown');
    expect(() => reg.assertUsable(h)).toThrow(ExecHostUnavailableError);
    expect(() => reg.guardPath('/mnt/exec-1/workspace/repo')).toThrow(ExecHostUnavailableError);
    // Not under a mount: always passes. Prefix lookalike too.
    expect(() => reg.guardPath('/workspace/repo')).not.toThrow();
    expect(() => reg.guardPath('/mnt/exec-10/x')).not.toThrow();
    reg.setHealth('exec-1', 'ok');
    expect(() => reg.guardPath('/mnt/exec-1/workspace/repo')).not.toThrow();
    reg.setHealth('exec-1', 'down', 'transport-lost');
    expect(() => reg.assertUsable(h)).toThrow(/transport-lost/);
    // Built-in: always usable here (its health is Lot 3).
    expect(() => reg.assertUsable(reg.builtin)).not.toThrow();
    expect(reg.mountRoots()).toEqual(['/mnt/exec-1']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('notifies health transitions / fresh checks and definition changes', () => {
    const { reg, dir } = registryWith([DEF]);
    const health: string[] = [];
    let defs = 0;
    reg.onHealthChanged((id) => health.push(id));
    reg.onDefinitionsChanged(() => defs++);
    reg.list();
    expect(defs).toBe(1);
    reg.list();
    expect(defs).toBe(1);
    reg.setHealth('exec-1', 'down', 'x');
    reg.setHealth('exec-1', 'down', 'x'); // no transition, no details: silent
    reg.setHealth('exec-1', 'ok');
    reg.setHealth('exec-1', 'ok', null, {} as never); // a fresh check
    expect(health).toEqual(['exec-1', 'exec-1', 'exec-1']);
    const file = nodePath.join(dir, 'exec-hosts.json');
    fs.writeFileSync(file, JSON.stringify({ hosts: [] }));
    const at = new Date(Date.now() + 5_000);
    fs.utimesSync(file, at, at);
    expect(reg.list().map((h) => h.id)).toEqual(['builtin']);
    expect(defs).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
