/**
 * Plugin runtime dependencies (post-review: Slack must be installable).
 *
 * `npm install --omit=dev` still RESOLVES devDependencies, so a plugin that
 * declares the unpublished `@swarm-os/plugin-sdk` as a dev dependency failed
 * with E404. The install now runs on a temporary package.json stripped of
 * devDependencies; dir/scan plugins get their deps installed at activation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { installPluginDeps, needsDepsInstall } from './deps.js';
import { SwarmDb } from '../db/index.js';
import { SwarmEventBus } from '../../events.js';
import { PluginStore } from './store.js';
import { PluginHost } from './host.js';
import type { Runner } from '../install-core/fetch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SLACK_BRIDGE = path.resolve(HERE, '../../../../../examples/plugins/slack-bridge');

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-deps-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Fake npm: records the package.json it was run against and "installs" its deps. */
function fakeNpm(seen: Array<Record<string, unknown>>): Runner {
  return vi.fn(async (_bin: string, args: string[], cwd: string) => {
    expect(args).toEqual(expect.arrayContaining(['install', '--omit=dev', '--ignore-scripts']));
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Record<string, unknown>;
    seen.push(pkg);
    for (const dep of Object.keys((pkg.dependencies as Record<string, string>) ?? {})) {
      fs.mkdirSync(path.join(cwd, 'node_modules', dep), { recursive: true });
    }
    return '';
  });
}

function copySlackBridge(dest: string): void {
  fs.cpSync(SLACK_BRIDGE, dest, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`),
  });
}

describe('installPluginDeps', () => {
  it('slack-bridge: installs runtime deps from a copy WITHOUT devDependencies; the plugin file is untouched', async () => {
    const dir = path.join(tmp, 'slack-bridge');
    copySlackBridge(dir);
    const original = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
    expect(JSON.parse(original).devDependencies).toHaveProperty('@swarm-os/plugin-sdk');
    expect(needsDepsInstall(dir)).toBe(true);

    const seen: Array<Record<string, unknown>> = [];
    expect(await installPluginDeps(dir, path.join(tmp, '.staging'), fakeNpm(seen))).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.devDependencies).toBeUndefined();
    expect(Object.keys(seen[0]!.dependencies as object)).toEqual(
      expect.arrayContaining(['@slack/socket-mode', '@slack/web-api']),
    );
    expect(fs.existsSync(path.join(dir, 'node_modules', '@slack', 'socket-mode'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(original);
    expect(needsDepsInstall(dir)).toBe(false);
    // The scratch dir is cleaned.
    expect(fs.readdirSync(path.join(tmp, '.staging'))).toEqual([]);
  });

  it('is a no-op without runtime dependencies', async () => {
    const dir = path.join(tmp, 'p');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', devDependencies: { x: '1' } }));
    const run = vi.fn();
    expect(await installPluginDeps(dir, path.join(tmp, '.staging'), run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(needsDepsInstall(dir)).toBe(false);
  });
});

function makeHost(pluginsDir: string, db: SwarmDb, runner: Runner) {
  return new PluginHost({
    store: new PluginStore(db),
    eventBus: new SwarmEventBus(),
    pluginsDir,
    zod: z,
    timeouts: { activateMs: 200, deactivateMs: 200 },
    depsRunner: runner,
    loadModule: async (d) => {
      // The real import would fail without the deps: assert they are there.
      if (!fs.existsSync(path.join(d, 'node_modules', '@slack', 'web-api'))) {
        throw new Error("Cannot find package '@slack/web-api'");
      }
      return { activate() {} };
    },
  });
}

describe('PluginHost — dir/scan plugin with dependencies (background install, review N2)', () => {
  let pluginsDir: string;
  let dir: string;
  let db: SwarmDb;
  let caps: string[];

  beforeEach(() => {
    pluginsDir = path.join(tmp, 'plugins');
    dir = path.join(pluginsDir, 'slack-bridge');
    fs.mkdirSync(pluginsDir, { recursive: true });
    copySlackBridge(dir);
    db = new SwarmDb(tmp);
    caps = (JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { capabilities: string[] }).capabilities;
  });
  afterEach(() => {
    db.close();
  });

  it('enable returns at once (installing), activates when the install ends; no reinstall later', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const runner = fakeNpm(seen);
    const host = makeHost(pluginsDir, db, runner);
    try {
      await host.scan();
      const view = await host.enable('slack-bridge', caps);
      expect(view.status).toBe('installing');
      await host.waitForDepsInstall('slack-bridge');
      expect(host.viewOf('slack-bridge').status).toBe('enabled');
      expect(seen[0]!.devDependencies).toBeUndefined();
      await host.disable('slack-bridge');
      expect((await host.enable('slack-bridge', caps)).status).toBe('enabled');
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await host.deactivateAll();
    }
  });

  it('boot never waits for the install (activateEnabled returns while npm still runs)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: Array<Record<string, unknown>> = [];
    const inner = fakeNpm(seen);
    const slow: Runner = async (bin, args, cwd) => {
      await gate;
      return inner(bin, args, cwd);
    };
    const host = makeHost(pluginsDir, db, slow);
    try {
      await host.scan();
      new PluginStore(db).patch('slack-bridge', { enabled: 1, granted_capabilities_json: JSON.stringify(caps) });
      await host.activateEnabled(); // must not hang on the gate
      expect(host.viewOf('slack-bridge').status).toBe('installing');
      release();
      await host.waitForDepsInstall('slack-bridge');
      expect(host.viewOf('slack-bridge').status).toBe('enabled');
    } finally {
      release();
      await host.deactivateAll();
    }
  });

  it('a failed install leaves the plugin in error, is NOT retried at boot, and an explicit enable retries', async () => {
    let fail = true;
    const seen: Array<Record<string, unknown>> = [];
    const ok = fakeNpm(seen);
    const runner = vi.fn(async (bin: string, args: string[], cwd: string) => {
      if (fail) throw new Error('npm ERR! network unreachable');
      return ok(bin, args, cwd);
    });
    const host = makeHost(pluginsDir, db, runner);
    try {
      await host.scan();
      await host.enable('slack-bridge', caps);
      await host.waitForDepsInstall('slack-bridge');
      const v = host.viewOf('slack-bridge');
      expect(v.status).toBe('error');
      expect(v.lastError).toMatch(/network unreachable/);
      expect(runner).toHaveBeenCalledTimes(1);

      // Next boot: no new attempt, still in error with a retry hint.
      await host.deactivateAll();
      await host.activateEnabled();
      expect(runner).toHaveBeenCalledTimes(1);
      expect(host.viewOf('slack-bridge').lastError).toMatch(/enable the plugin again/);

      // The operator re-enables once the network is back.
      fail = false;
      expect((await host.enable('slack-bridge', caps)).status).toBe('installing');
      await host.waitForDepsInstall('slack-bridge');
      expect(host.viewOf('slack-bridge').status).toBe('enabled');
      expect(runner).toHaveBeenCalledTimes(2);
    } finally {
      await host.deactivateAll();
    }
  });
});

describe('installPluginDeps — shipped node_modules and local file: deps (review N2)', () => {
  it('never deletes nor reinstalls an existing node_modules', async () => {
    const dir = path.join(tmp, 'vendored');
    copySlackBridge(dir);
    fs.mkdirSync(path.join(dir, 'node_modules', 'kept'), { recursive: true });
    const run = vi.fn();
    expect(await installPluginDeps(dir, path.join(tmp, '.staging'), run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'node_modules', 'kept'))).toBe(true);
  });

  it('resolves relative file:/link: specs from the PLUGIN folder, not the temp dir', async () => {
    const dir = path.join(tmp, 'local');
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'local', dependencies: { a: 'file:./vendor/a', b: 'link:../b', c: '^1.0.0' } }),
    );
    const seen: Array<Record<string, unknown>> = [];
    await installPluginDeps(dir, path.join(tmp, '.staging'), fakeNpm(seen));
    const deps = seen[0]!.dependencies as Record<string, string>;
    expect(deps.a).toBe(`file:${path.resolve(dir, 'vendor/a').replace(/\\/g, '/')}`);
    expect(deps.b).toBe(`link:${path.resolve(dir, '../b').replace(/\\/g, '/')}`);
    expect(deps.c).toBe('^1.0.0');
  });
});
