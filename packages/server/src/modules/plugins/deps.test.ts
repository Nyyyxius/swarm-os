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

describe('PluginHost — dir/scan plugin with dependencies', () => {
  it('installs the dependencies at activation when node_modules is absent', async () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const dir = path.join(pluginsDir, 'slack-bridge');
    fs.mkdirSync(pluginsDir, { recursive: true });
    copySlackBridge(dir);
    const db = new SwarmDb(tmp);
    const seen: Array<Record<string, unknown>> = [];
    const runner = fakeNpm(seen);
    const host = new PluginHost({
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
    try {
      await host.scan();
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { capabilities: string[] };
      const view = await host.enable('slack-bridge', manifest.capabilities);
      expect(view.status).toBe('enabled');
      expect(runner).toHaveBeenCalledTimes(1);
      expect(seen[0]!.devDependencies).toBeUndefined();
      // Second activation: node_modules present → no reinstall.
      await host.disable('slack-bridge');
      await host.enable('slack-bridge', manifest.capabilities);
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await host.deactivateAll();
      db.close();
    }
  });
});
