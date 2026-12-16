import { defineConfig } from 'vitest/config';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Official plugins (`plugins/<name>/`) — fourth Vitest project, same layout as
 * `examples/vitest.config.ts`: a plugin ships as a verbatim directory (no
 * build), its tests live in a sibling `test/` folder excluded from the
 * package (`files` in its package.json).
 *
 * The tests never load the plugins' npm dependencies (e.g. the Slack SDKs):
 * the plugin code takes its SDK clients as injected factories, so `pnpm test`
 * runs without installing anything under `plugins/`.
 */
export default defineConfig({
  test: {
    name: 'plugins',
    root: path.dirname(fileURLToPath(import.meta.url)),
    environment: 'node',
    globals: false,
    include: ['*/test/*.test.js'],
  },
});
