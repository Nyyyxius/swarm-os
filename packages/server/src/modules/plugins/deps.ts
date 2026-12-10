/**
 * Plugin runtime dependencies — `npm install` of a plugin's `dependencies`
 * WITHOUT ever resolving its `devDependencies`.
 *
 * Why not simply `npm install --omit=dev` in the plugin folder: npm still
 * RESOLVES the dev tree (it builds the full ideal tree, then omits it from
 * disk), so a plugin whose package.json declares an unpublished dev-only
 * package — every official connector plugin declares `@swarm-os/plugin-sdk`
 * for its types — fails with E404 before anything is installed.
 *
 * So the install runs in a TEMPORARY directory holding a copy of package.json
 * stripped of `devDependencies` (the plugin's own file is never touched, even
 * if the process dies mid-install), and the resulting `node_modules` is moved
 * into the plugin folder. `--ignore-scripts`: a dependency's lifecycle scripts
 * never run on the host.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runner } from '../install-core/fetch.js';
import { withModule } from '../../logger.js';

const log = withModule('plugins.deps');

export const NPM_INSTALL_ARGS = [
  'install',
  '--omit=dev',
  '--no-audit',
  '--no-fund',
  '--ignore-scripts',
  '--no-package-lock',
] as const;

interface PackageJson {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * Rewrite RELATIVE `file:` / `link:` specs to absolute paths: the install runs
 * in a temporary directory, from which `file:./vendor/x` would not resolve
 * (second review N2). Other specs are left untouched.
 */
export function absolutizeLocalSpecs(
  dir: string,
  deps: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(deps)) {
    const m = typeof spec === 'string' ? /^(file:|link:)(.*)$/.exec(spec) : null;
    if (m && m[2] && !path.isAbsolute(m[2])) {
      out[name] = `${m[1]}${path.resolve(dir, m[2]).replace(/\\/g, '/')}`;
    } else {
      out[name] = spec;
    }
  }
  return out;
}

/**
 * The useful part of a failed npm run: its first `npm ERR!` / `npm error` /
 * `error` lines (the cause — E404, ETARGET, network…), not the truncated tail
 * (which is mostly "A complete log of this run can be found in…"). Falls back
 * to the head of the output.
 */
export function summarizeNpmErrors(output: string, maxLines = 8, maxChars = 1500): string {
  const noise = /complete log of this run|^(npm (err!|error)|error)\s*$|\.log$|^(npm (err!|error)\s+)?(a )?verbose/i;
  const useful = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(npm (ERR!|error)|error)\b/i.test(l) && !noise.test(l));
  const text = useful.length > 0 ? useful.slice(0, maxLines).join('\n') : output.trim();
  return text.slice(0, maxChars);
}

/** Read `<dir>/package.json`, or null when absent. Throws on invalid JSON. */
export function readPackageJson(dir: string): PackageJson | null {
  const p = path.join(dir, 'package.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')) as PackageJson;
}

/** Does the plugin declare runtime dependencies? */
export function hasRuntimeDeps(pkg: PackageJson | null): boolean {
  return !!pkg?.dependencies && Object.keys(pkg.dependencies).length > 0;
}

/**
 * A plugin dropped into the plugins folder (dir / scan) with runtime deps and
 * no `node_modules` yet — its dependencies must be installed before activation.
 */
export function needsDepsInstall(dir: string): boolean {
  try {
    return hasRuntimeDeps(readPackageJson(dir)) && !fs.existsSync(path.join(dir, 'node_modules'));
  } catch {
    return false; // invalid package.json: the loader reports it
  }
}

/** Is `pkgPath` still there with exactly `text` (the content the install started from)? */
function samePackageJson(pkgPath: string, text: string | null): boolean {
  try {
    return text !== null && fs.readFileSync(pkgPath, 'utf8') === text;
  } catch {
    return false;
  }
}

/**
 * Install the runtime dependencies of the plugin in `dir` (no-op without any).
 * `workRoot` is a writable scratch directory on the same filesystem (the
 * plugins `.staging`), so the final move is a rename. Returns whether an
 * install ran. Throws the runner's error on failure (caller maps it).
 */
export async function installPluginDeps(dir: string, workRoot: string, run: Runner): Promise<boolean> {
  const pkgPath = path.join(dir, 'package.json');
  const pkgText = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf8') : null;
  const pkg = readPackageJson(dir);
  if (!hasRuntimeDeps(pkg)) return false;
  // Shipped dependencies (vendored / bundleDependencies): never reinstalled,
  // never deleted (second review N2).
  if (fs.existsSync(path.join(dir, 'node_modules'))) return false;
  const { devDependencies: _dev, ...rest } = pkg as PackageJson;
  const stripped: PackageJson = { ...rest, dependencies: absolutizeLocalSpecs(dir, rest.dependencies ?? {}) };
  fs.mkdirSync(workRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(workRoot, 'deps-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(stripped, null, 2));
    // `.npmrc` of the plugin (registry/scopes) still applies.
    const npmrc = path.join(dir, '.npmrc');
    if (fs.existsSync(npmrc)) fs.copyFileSync(npmrc, path.join(tmp, '.npmrc'));
    await run('npm', [...NPM_INSTALL_ARGS], tmp);
    const built = path.join(tmp, 'node_modules');
    const target = path.join(dir, 'node_modules');
    // Third review N7: the plugin may have been uninstalled or replaced while
    // npm ran. Its folder is never recreated, and dependencies resolved for a
    // previous package.json are never moved into a new one — discard them.
    if (!samePackageJson(pkgPath, pkgText)) {
      log.warn({ event: 'plugins.deps_install_discarded', dir, reason: 'plugin removed or replaced meanwhile' });
      return false;
    }
    if (fs.existsSync(target)) return false; // appeared meanwhile: keep it
    if (fs.existsSync(built)) {
      try {
        fs.renameSync(built, target);
      } catch (err) {
        // Cross-device staging: copy — only while the plugin folder still
        // exists (cpSync would recreate missing parents).
        if (!fs.existsSync(dir)) throw err;
        fs.cpSync(built, target, { recursive: true });
      }
    } else {
      fs.mkdirSync(target);
    }
    log.info({ event: 'plugins.deps_installed', dir, count: Object.keys(stripped.dependencies ?? {}).length });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
