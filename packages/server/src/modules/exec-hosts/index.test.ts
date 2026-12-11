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
