/**
 * scripts/verify-kilo.ts
 *
 * Provider spike — establish, empirically, that Kilo CLI (`@kilocode/cli`, a
 * fork of opencode) can be driven the way `packages/server/src/modules/
 * providers/kilo.ts` drives it.
 *
 * Run via `pnpm verify:kilo`, on Linux. Rewrites `verify-kilo.report.md`.
 *
 * Unlike `verify-opencode.ts`, which came BEFORE its adapter, this one runs the
 * REAL `KiloProvider`: `prepareSessionConfig` → `writeMcpConfig` → `buildSpawn`,
 * then node-pty. What is proven is the argv, env and config we actually ship.
 * The one thing it rewrites is the gateway's base url in the inline config.
 *
 * Invariants, same as the opencode spike:
 *  1. Nothing is installed globally: the CLI goes to a throw-away prefix under
 *     $TMPDIR (KILO_SPIKE_BIN=<path> reuses an existing binary).
 *  2. No real user config is read or written: every process runs under its own
 *     XDG roots, and everything is removed on exit (KILO_SPIKE_KEEP=1 keeps it).
 *  3. No real model call, and no hunting for a key. The gateway is a local fake
 *     that records each request and scripts the replies. Only K9 talks to the
 *     real one, and only when KILO_SPIKE_LIVE_KEY is set.
 */

import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OpencodeControlPlaneSource } from '../packages/server/src/modules/orchestrator/context-usage-opencode.js';
import {
  KILO_API_KEY_ENV,
  KILO_GATEWAY_BASE_URL,
  KiloProvider,
} from '../packages/server/src/modules/providers/kilo.js';
import { IDENTITY_PATH_MAPPER } from '../packages/server/src/modules/providers/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORT_PATH = resolve(HERE, 'verify-kilo.report.md');
const ROOT = mkdtempSync(join(tmpdir(), 'swarm-os-kilo-spike-'));
const LIVE_KEY = process.env['KILO_SPIKE_LIVE_KEY'] ?? null;

const FAKE_KEY = 'SPIKE-NOT-A-REAL-KILO-KEY';
const ORCH = 'orch_spike';
const SECRET = 'sekret_abc123';
const ROLE_MARKER = 'SWARM_PREAMBLE_MARKER_7719';
const MODEL = 'anthropic/claude-opus-5';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

type Status = 'CONFIRMED' | 'REFUTED' | 'UNVERIFIED';
interface Check {
  id: string;
  title: string;
  status: Status;
  facts: Array<[string, unknown]>;
  notes: string;
}
const checks: Check[] = [];

/** CONFIRMED when every boolean fact holds; the other facts are evidence. */
function record(id: string, title: string, facts: Array<[string, unknown]>, notes: string): void {
  const ok = facts.every(([, v]) => v !== false);
  checks.push({ id, title, status: ok ? 'CONFIRMED' : 'REFUTED', facts, notes });
  console.log(`${ok ? 'CONFIRMED' : 'REFUTED  '} ${id} ${title}`);
  for (const [k, v] of facts) console.log(`            ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
}

// ---------------------------------------------------------------------------
// Fakes: MCP server, gateway, egress-recording proxy
// ---------------------------------------------------------------------------

// Under pnpm these only resolve from packages/server.
const serverRequire = createRequire(resolve(HERE, '../packages/server/index.js'));
const load = async (spec: string): Promise<Record<string, unknown>> =>
  (await import(pathToFileURL(serverRequire.resolve(spec)).href)) as Record<string, unknown>;

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return addr.port;
}

const mcpEvents: string[] = [];

/** Same shape as `modules/mcp/server.ts`: secret in the path, stateless. */
async function startFakeMcp(): Promise<{ server: Server; port: number }> {
  /* eslint-disable @typescript-eslint/no-explicit-any -- untyped dynamic imports */
  const { McpServer } = (await load('@modelcontextprotocol/sdk/server/mcp.js')) as any;
  const { StreamableHTTPServerTransport } = (await load(
    '@modelcontextprotocol/sdk/server/streamableHttp.js',
  )) as any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const server = createServer((req, res) => {
    void (async () => {
      if (req.url !== `/mcp/${ORCH}/${SECRET}`) {
        mcpEvents.push('rejected');
        res.statusCode = 404;
        res.end();
        return;
      }
      const raw = req.method === 'POST' ? await readBody(req) : '';
      const body = raw ? (JSON.parse(raw) as { method?: string }) : undefined;
      if (body?.method) mcpEvents.push(body.method);
      const sdk = new McpServer({ name: 'swarm-probe', version: '0.0.1' });
      sdk.registerTool('team.whoami', { description: 'Who am I', inputSchema: {} }, async () => {
        mcpEvents.push('CALLED team.whoami');
        return { content: [{ type: 'text', text: 'WHOAMI_OK' }] };
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void sdk.close();
      });
      await sdk.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  return { server, port: await listen(server) };
}

interface Turn {
  auth: string;
  model: string;
  system: string;
  all: string;
  tools: string[];
  lastRole: string;
  raw: string;
}
const turns: Turn[] = [];

const USAGE = { prompt_tokens: 1200, completion_tokens: 34, total_tokens: 1234 };

/**
 * OpenRouter-compatible chat endpoint. The reply is scripted by the LAST user
 * message, so one live TUI can be walked through every scenario.
 */
async function startFakeGateway(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = JSON.parse(raw) as {
        model?: string;
        stream?: boolean;
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role: string; content: unknown }>;
      };
      const messages = body.messages ?? [];
      const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
      const turn: Turn = {
        auth: req.headers.authorization ?? '',
        model: body.model ?? '',
        system: messages.filter((m) => m.role === 'system').map((m) => text(m.content)).join('\n'),
        all: JSON.stringify(messages),
        tools: (body.tools ?? []).map((t) => t.function?.name ?? ''),
        lastRole: messages.at(-1)?.role ?? '',
        raw,
      };
      turns.push(turn);

      const lastUser = text(messages.filter((m) => m.role === 'user').at(-1)?.content);
      const answered = turn.lastRole === 'tool';
      let call: { name: string; args: unknown } | null = null;
      if (!answered && turn.tools.length > 0) {
        const whoami = turn.tools.find((t) => t.endsWith('whoami'));
        if (lastUser.includes('CALL_MCP') && whoami) call = { name: whoami, args: {} };
        if (lastUser.includes('CALL_BASH') && turn.tools.includes('bash')) {
          call = { name: 'bash', args: { command: 'cat /etc/hostname', description: 'probe' } };
        }
      }
      const base = { id: 'gen-spike', created: Math.floor(Date.now() / 1000), model: body.model };
      const message = call
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                index: 0,
                id: `call_${turns.length}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { role: 'assistant', content: 'FAKE_GATEWAY_OK' };
      const finish = call ? 'tool_calls' : 'stop';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (o: unknown): void => void res.write(`data: ${JSON.stringify(o)}\n\n`);
        const obj = { ...base, object: 'chat.completion.chunk' };
        send({ ...obj, choices: [{ index: 0, delta: message, finish_reason: null }] });
        send({ ...obj, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        send({ ...obj, choices: [], usage: USAGE });
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ...base,
            object: 'chat.completion',
            choices: [{ index: 0, message, finish_reason: finish }],
            usage: USAGE,
          }),
        );
      }
    })().catch(() => res.destroy());
  });
  return { server, port: await listen(server) };
}

/** CONNECT proxy that forwards, and remembers who was called. */
async function startProxy(hosts: Set<string>): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    hosts.add(`http:${req.url ?? ''}`);
    res.writeHead(502);
    res.end();
  });
  server.on('connect', (req, client) => {
    const [host = '', port = '443'] = (req.url ?? '').split(':');
    hosts.add(host);
    const upstream = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  return { server, port: await listen(server) };
}

// ---------------------------------------------------------------------------
// CLI + adapter plumbing
// ---------------------------------------------------------------------------

function installKilo(): string {
  const given = process.env['KILO_SPIKE_BIN'];
  if (given) return resolve(given);
  const prefix = join(ROOT, 'prefix');
  mkdirSync(prefix, { recursive: true });
  const r = spawnSync('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', '@kilocode/cli'], {
    encoding: 'utf8',
    timeout: 300_000,
  });
  const bin = join(prefix, 'node_modules', '.bin', 'kilo');
  if (!existsSync(bin)) throw new Error(`npm install failed: ${r.stderr}`);
  return bin;
}

const KILO = installKilo();

/**
 * Async on purpose: the fakes live in THIS process, so a `spawnSync` would block
 * the very server the CLI is waiting for.
 */
async function kilo(args: string[], env: Record<string, string>): Promise<string> {
  return await new Promise((done) => {
    const child = spawnChild(KILO, args, { env: { ...process.env, ...env }, cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', () => {
      clearTimeout(timer);
      done(out);
    });
  });
}

/** A bare env with its own XDG roots and nothing of ours in it. */
function bareEnv(name: string): Record<string, string> {
  const dir = join(ROOT, name);
  return {
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_STATE_HOME: join(dir, 'state'),
    KILO_TELEMETRY_LEVEL: 'off',
    KILO_NO_DAEMON: '1',
  };
}

interface Pty {
  write(s: string): void;
  kill(): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: unknown) => void): void;
}

interface Live {
  pty: Pty;
  bytes: () => number;
  screen: () => string;
  exited: () => unknown;
  control: { baseUrl: string; username: string; password: string };
  env: Record<string, string>;
  args: string[];
}

/** Spawn through the real adapter. `tweak` is for negative controls only. */
async function launch(
  name: string,
  opts: {
    prompt: string | null;
    mcpPort: number;
    baseUrl: string | null;
    key?: string;
    tweak?: (args: string[], env: Record<string, string>, config: Record<string, unknown>) => string[];
    extraEnv?: Record<string, string>;
  },
): Promise<Live> {
  const provider = new KiloProvider({ getKiloApiKey: () => opts.key ?? FAKE_KEY });
  const cwd = join(ROOT, `work-${name}`);
  mkdirSync(cwd, { recursive: true });
  const { configDir } = provider.prepareSessionConfig({
    sessionId: name,
    orchestratorId: ORCH,
    cwd,
    transport: 'local',
    paths: IDENTITY_PATH_MAPPER,
    preamble: `${ROLE_MARKER}\nYou are a swarm-os teammate.\n`,
    runtimeRoot: join(ROOT, 'runtime'),
  });
  provider.writeMcpConfig({
    sessionId: name,
    orchestratorId: ORCH,
    sessionSecret: SECRET,
    mcpHost: '127.0.0.1',
    mcpPort: opts.mcpPort,
    configDir,
  } as Parameters<KiloProvider['writeMcpConfig']>[0]);
  const spawn = provider.buildSpawn({
    model: MODEL,
    effort: 'high',
    permissionMode: 'bypassPermissions',
    initialPrompt: opts.prompt,
    preamble: null,
    resumeNotice: null,
    cwd,
    configDir,
    mcpConfigPath: null,
    paths: IDENTITY_PATH_MAPPER,
  });
  const env = { ...spawn.env, ...spawn.secretEnv };
  let config = env['KILO_CONFIG_CONTENT'] ?? '';
  if (opts.baseUrl) config = config.replace(KILO_GATEWAY_BASE_URL, opts.baseUrl);
  let args = spawn.args;
  if (opts.tweak) {
    const parsed = JSON.parse(config) as Record<string, unknown>;
    args = opts.tweak(args, env, parsed);
    config = JSON.stringify(parsed);
  }
  env['KILO_CONFIG_CONTENT'] = config;

  const ptyModule = await load('node-pty');
  const ptySpawn = (ptyModule['spawn'] ??
    (ptyModule['default'] as Record<string, unknown>)['spawn']) as (
    f: string,
    a: string[],
    o: unknown,
  ) => Pty;
  const pty = ptySpawn(KILO, args, {
    name: 'xterm-256color',
    cols: 120,
    rows: 40,
    cwd,
    env: { ...process.env, ...env, ...opts.extraEnv },
  });
  let raw = '';
  let exit: unknown = null;
  pty.onData((d) => (raw += d));
  pty.onExit((e) => (exit = e));
  const control = provider.controlPlane(configDir);
  if (!control) throw new Error('no control plane');
  return {
    pty,
    bytes: () => raw.length,
    // eslint-disable-next-line no-control-regex -- ANSI is the subject matter
    screen: () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ''),
    exited: () => exit,
    control,
    env,
    args,
  };
}

const authHeader = (c: Live['control'], password = c.password): string =>
  `Basic ${Buffer.from(`${c.username}:${password}`).toString('base64')}`;

/** Follow `GET /event` and collect the event types. */
function followEvents(live: Live, seen: Set<string>): AbortController {
  const abort = new AbortController();
  void (async () => {
    while (!abort.signal.aborted) {
      try {
        const res = await fetch(`${live.control.baseUrl}/event`, {
          headers: { Authorization: authHeader(live.control) },
          signal: abort.signal,
        });
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const type = /"type":"([\w.]+)"/.exec(line)?.[1];
            if (type) seen.add(type);
          }
        }
      } catch {
        await sleep(200);
      }
    }
  })();
  return abort;
}

/** Turns that carry the tool array: the agent's own, not the title generator's. */
const agentTurns = (from = 0): Turn[] => turns.slice(from).filter((t) => t.tools.length > 0);

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const version = (await kilo(['--version'], bareEnv('version'))).trim().split('\n').at(-1) ?? '?';
  console.log(`kilo ${version} — ${KILO}\n`);
  const mcp = await startFakeMcp();
  const gateway = await startFakeGateway();
  const gatewayUrl = `http://127.0.0.1:${gateway.port}/api/v1`;

  // K0 — CLI surface
  const help = await kilo(['--help'], bareEnv('help'));
  record(
    'K0',
    'CLI surface',
    [
      ['`kilo [project]` is the default command', /kilo \[project\][^\n]*\[default\]/.test(help)],
      ...['--auto', '--port', '--hostname', '--model', '--prompt'].map(
        (f): [string, unknown] => [`flag ${f}`, help.includes(`${f} `)],
      ),
    ],
    'Same surface as opencode: the positional is the PROJECT PATH, the first message goes through `--prompt`.',
  );

  // K1 — isolation and the renamed variables
  const iso = bareEnv('iso');
  const paths = await kilo(['debug', 'paths'], iso);
  const renamed = await kilo(['debug', 'config'], {
    ...iso,
    KILO_CONFIG_CONTENT: '{"username":"NEW_NAME"}',
  });
  const legacy = await kilo(['debug', 'config'], {
    ...iso,
    OPENCODE_CONFIG_CONTENT: '{"username":"OLD_NAME"}',
  });
  record(
    'K1',
    'Per-session isolation, and the renamed env vars',
    [
      [
        'config, data, cache and state all under the session XDG roots',
        ['config', 'data', 'cache', 'state'].every((k) =>
          paths.includes(join(ROOT, 'iso', k, 'kilo')),
        ),
      ],
      ['KILO_CONFIG_CONTENT is loaded', renamed.includes('NEW_NAME')],
      ['OPENCODE_CONFIG_CONTENT is ignored, silently', !legacy.includes('OLD_NAME')],
    ],
    'An adapter that kept the `OPENCODE_*` names would boot an agent with no MCP and no role, and no error.',
  );

  // K5a — the built-in provider
  const builtin = bareEnv('builtin');
  const withKey = await kilo(['models', 'kilo'], { ...builtin, [KILO_API_KEY_ENV]: FAKE_KEY });
  record(
    'K5a',
    'The built-in `kilo` provider does not work from an API key',
    [
      ['`kilo models kilo` with KILO_API_KEY set → "Provider not found"', /Provider not found: kilo/.test(withKey)],
    ],
    'It only exists for a managed account (browser sign-in, OS keychain). If this check is ever REFUTED, the CLI ' +
      'accepts a key again and `kilo.ts` could drop the provider it declares.',
  );

  // Session A: the adapter exactly as shipped
  const events = new Set<string>();
  const a = await launch('a', { prompt: 'FIRST_TURN CALL_MCP', mcpPort: mcp.port, baseUrl: gatewayUrl });
  const stopA = followEvents(a, events);
  const booted = await until(() => agentTurns().some((t) => t.lastRole === 'tool'), 60_000);
  await sleep(3_000);
  const first = agentTurns()[0];

  record(
    'K2',
    'team-comms over streamable HTTP',
    [
      ['server saw initialize + tools/list', mcpEvents.includes('initialize') && mcpEvents.includes('tools/list')],
      ['adapter name for team.whoami', new KiloProvider().mcpToolName('team.whoami')],
      [
        'the model is offered that exact name',
        first?.tools.includes(new KiloProvider().mcpToolName('team.whoami')) ?? false,
      ],
      ['the tool really ran', mcpEvents.includes('CALLED team.whoami')],
      ['no request with a wrong secret', !mcpEvents.includes('rejected')],
    ],
    'Config block `mcp.team = { type: "remote", url, enabled, timeout }`, secret in the URL path.',
  );

  record(
    'K5b',
    'The declared `kilo-gateway` provider',
    [
      ['`--prompt` submitted the first turn by itself', booted],
      ['key sent as a bearer token', first?.auth === `Bearer ${FAKE_KEY}`],
      ['model id on the wire', first?.model ?? '(no request)'],
      ['model id is the bare gateway slug', first?.model === MODEL],
      ['prompt-cache markers are sent for a Claude model', first?.raw.includes('cache_control') ?? false],
      ['usage asked for, so cost can be computed', first?.raw.includes('"usage"') ?? false],
    ],
    'A Claude agent without `cache_control` would pay the full input price on every turn.',
  );

  const marker = first?.system.includes(ROLE_MARKER) ?? false;

  // K7 — silence when idle
  await sleep(4_000);
  const idleFrom = a.bytes();
  await sleep(10_000);
  const idleBytes = a.bytes() - idleFrom;
  record(
    'K7',
    'The PTY goes quiet when the agent is idle',
    [
      ['bytes over 10 s', idleBytes],
      ['under 50 B/s', idleBytes < 500],
      ['process alive', a.exited() === null],
    ],
    '`Session` derives idleness from this silence.',
  );

  // `Session`'s own cadence for `inkSubmitDance: true`: text, then a lone CR.
  const submit = async (text: string, gapMs = 150): Promise<void> => {
    a.pty.write(text);
    await sleep(gapMs);
    a.pty.write('\r');
  };

  // K6 — injection
  let mark = turns.length;
  a.pty.write('INJECT_ONESHOT\r');
  const oneShot = await until(() => agentTurns(mark).some((t) => t.all.includes('INJECT_ONESHOT')), 20_000);
  await sleep(2_000);
  mark = turns.length;
  await submit('INJECT_DANCE');
  const dance = await until(() => agentTurns(mark).some((t) => t.all.includes('INJECT_DANCE')), 20_000);
  await sleep(2_000);
  // A slash command in ONE write: did it open a new session? Then undo it.
  const sessionCount = async (): Promise<number> => {
    const res = await fetch(`${a.control.baseUrl}/session`, {
      headers: { Authorization: authHeader(a.control) },
    });
    return ((await res.json()) as unknown[]).length;
  };
  const screenFrom = a.screen().length;
  a.pty.write('/clear\r');
  await sleep(3_000);
  const palette = a.screen().slice(screenFrom);
  const oneShotSlashRan = palette.includes('Ask anything');
  // Enter runs the highlighted entry, i.e. the pending /clear itself.
  a.pty.write('\r');
  await sleep(3_000);
  mark = turns.length;
  await submit('FIRST_TURN again');
  await until(() => agentTurns(mark).some((t) => t.all.includes('FIRST_TURN again')), 20_000);
  await sleep(2_000);
  record(
    'K6',
    'Injecting a message into the PTY',
    [
      ['message in one write, `text\\r`: submitted', oneShot],
      ['message in two writes, text then CR: submitted', dance],
      ['slash command in one write: left in the palette, NOT run', !oneShotSlashRan],
      ['the lone CR that follows runs it', (await sessionCount()) === 2],
    ],
    'Hence `inkSubmitDance: true`: one write is enough for a message, not for a slash command.',
  );

  // K8 — control plane
  const denied = await fetch(`${a.control.baseUrl}/session`).then((r) => r.status, () => 0);
  const wrong = await fetch(`${a.control.baseUrl}/session`, {
    headers: { Authorization: authHeader(a.control, 'wrong') },
  }).then((r) => r.status, () => 0);
  const source = new OpencodeControlPlaneSource({ controlPlane: () => a.control });
  const reading = await source.read();
  const sample = reading.kind === 'sample' ? reading : null;
  record(
    'K8',
    'HTTP control plane, and the context/cost reading built on it',
    [
      ['no credentials → 401', denied === 401],
      ['wrong password → 401', wrong === 401],
      ['session.idle seen on GET /event', events.has('session.idle')],
      ['OpencodeControlPlaneSource.read()', reading],
      ['occupancy is the last request (1234 tokens)', sample?.usedTokens === USAGE.total_tokens],
      ['context window known', (sample?.limitTokens ?? 0) > 0],
      ['tokens billed', (reading.tokens?.in ?? 0) > 0],
      ['cost reported, not $0', (reading.reportedCostUsd ?? 0) > 0],
    ],
    'The class is the one opencode uses, unchanged. Window and cost exist only because the adapter puts them in the config.',
  );

  // K3 — /clear and /compact
  mark = turns.length;
  await submit('/clear', 300);
  await sleep(4_000);
  await submit('AFTER_CLEAR');
  await until(() => agentTurns(mark).some((t) => t.all.includes('AFTER_CLEAR')), 20_000);
  const cleared = agentTurns(mark).find((t) => t.all.includes('AFTER_CLEAR'));
  await sleep(2_000);
  mark = turns.length;
  await submit('/compact', 300);
  const compacted = await until(() => turns.length > mark, 20_000);
  await sleep(4_000);
  mark = turns.length;
  await submit('AFTER_COMPACT');
  await until(() => agentTurns(mark).some((t) => t.all.includes('AFTER_COMPACT')), 20_000);
  const after = agentTurns(mark).find((t) => t.all.includes('AFTER_COMPACT'));
  record(
    'K3',
    'The role survives /clear and /compact',
    [
      ['role in the system prompt on turn 1', marker],
      ['/clear: role still in the system prompt', cleared?.system.includes(ROLE_MARKER) ?? false],
      ['/clear: previous conversation gone', cleared ? !cleared.all.includes('FIRST_TURN') : false],
      ['/clear: team tools still offered', cleared?.tools.some((t) => t.endsWith('whoami')) ?? false],
      ['/compact: a summary request was made', compacted],
      ['/compact: role still in the system prompt', after?.system.includes(ROLE_MARKER) ?? false],
    ],
    '`instructions: [<absolute path>]` is re-read on every request.',
  );

  // K4 — unattended, with its negative control
  mark = turns.length;
  await submit('CALL_BASH please');
  const ran = await until(
    () => agentTurns(mark).some((t) => t.lastRole === 'tool' && t.all.includes('CALL_BASH')),
    20_000,
  );
  stopA.abort();
  a.pty.kill();

  const blockedEvents = new Set<string>();
  const b = await launch('b', {
    prompt: 'CALL_BASH please',
    mcpPort: mcp.port,
    baseUrl: gatewayUrl,
    tweak: (args, _env, config) => {
      delete config['permission'];
      config['permission'] = { '*': 'ask' };
      return args.filter((x) => x !== '--auto');
    },
  });
  const stopB = followEvents(b, blockedEvents);
  mark = turns.length;
  await until(() => blockedEvents.has('permission.asked'), 45_000);
  await sleep(3_000);
  const blockedRan = agentTurns(mark).some((t) => t.lastRole === 'tool');
  stopB.abort();
  b.pty.kill();
  record(
    'K4',
    'Unattended operation',
    [
      ['as shipped: a command reading outside the cwd runs', ran],
      ['as shipped: no permission.asked', !events.has('permission.asked')],
      ['negative control, no --auto and permission "ask": blocked', !blockedRan],
      ['negative control: permission.asked on GET /event', blockedEvents.has('permission.asked')],
    ],
    'The negative control shows the probe can see a blocked agent.',
  );

  // K10 — what leaves the machine
  const quietHosts = new Set<string>();
  const loudHosts = new Set<string>();
  for (const [name, hosts, strip] of [
    ['quiet', quietHosts, false],
    ['loud', loudHosts, true],
  ] as const) {
    const proxy = await startProxy(hosts);
    const url = `http://127.0.0.1:${proxy.port}`;
    const live = await launch(`egress-${name}`, {
      prompt: 'hello',
      mcpPort: mcp.port,
      baseUrl: gatewayUrl,
      extraEnv: { HTTPS_PROXY: url, HTTP_PROXY: url, NO_PROXY: '127.0.0.1,localhost' },
      ...(strip
        ? {
            tweak: (args: string[], env: Record<string, string>): string[] => {
              delete env['KILO_TELEMETRY_LEVEL'];
              delete env['KILO_DISABLE_DEFAULT_PLUGINS'];
              return args;
            },
          }
        : {}),
    });
    await sleep(25_000);
    live.pty.kill();
    await sleep(1_000);
    proxy.server.closeAllConnections();
    proxy.server.close();
  }
  const telemetry = (hosts: Set<string>): string[] => [...hosts].filter((h) => /posthog|telemetry|otel|sentry/i.test(h));
  record(
    'K10',
    'Outbound hosts of an idle-ish agent (gateway excluded, it is faked)',
    [
      ['as shipped', [...quietHosts].sort()],
      ['without our opt-outs', [...loudHosts].sort()],
      ['no telemetry host as shipped', telemetry(quietHosts).length === 0],
    ],
    `Telemetry hosts without the opt-outs: ${telemetry(loudHosts).join(', ') || 'none seen in 25 s'}.`,
  );

  // K9 — the only leg that needs a real key
  if (LIVE_KEY) {
    const live = await launch('live', {
      prompt: 'Reply with the single word PONG.',
      mcpPort: mcp.port,
      baseUrl: null,
      key: LIVE_KEY,
    });
    const src = new OpencodeControlPlaneSource({ controlPlane: () => live.control });
    let got = await src.read();
    const deadline = Date.now() + 90_000;
    while (got.kind !== 'sample' && Date.now() < deadline) {
      await sleep(2_000);
      got = await src.read();
    }
    live.pty.kill();
    record('K9', 'Live round-trip through the Kilo Gateway', [
      ['a completed assistant message', got.kind === 'sample'],
      ['reading', got],
    ], 'Real key, real model.');
  } else {
    checks.push({
      id: 'K9',
      title: 'Live round-trip through the Kilo Gateway',
      status: 'UNVERIFIED',
      facts: [],
      notes:
        'No key in this environment. Not proven: that a real key is accepted and that a real completion streams ' +
        'back. Close it with `KILO_SPIKE_LIVE_KEY=<key> pnpm verify:kilo`.',
    });
    console.log('UNVERIFIED K9 Live round-trip (set KILO_SPIKE_LIVE_KEY)');
  }

  mcp.server.closeAllConnections();
  gateway.server.closeAllConnections();
  mcp.server.close();
  gateway.server.close();
  writeReport(version);
}

function writeReport(version: string): void {
  const count = (s: Status): number => checks.filter((c) => c.status === s).length;
  const scrub = (s: string): string => s.replaceAll(ROOT, '<spike>');
  const lines = [
    '# verify-kilo — report',
    '',
    'Generated by `pnpm verify:kilo` (`scripts/verify-kilo.ts`). Do not edit by hand.',
    '',
    `- kilo ${version}, node ${process.version}, ${process.platform} ${process.arch}`,
    `- ${new Date().toISOString().slice(0, 10)}`,
    `- ${count('CONFIRMED')} CONFIRMED / ${count('REFUTED')} REFUTED / ${count('UNVERIFIED')} UNVERIFIED`,
    '',
    'Every session below was built by the real `KiloProvider` and run in a real PTY. The gateway is a local fake; only K9 uses the real one.',
    '',
  ];
  for (const c of checks) {
    lines.push(`## ${c.id} — ${c.title}`, '', `**${c.status}**`, '');
    for (const [k, v] of c.facts) {
      lines.push(`- ${k}: \`${scrub(typeof v === 'string' ? v : JSON.stringify(v))}\``);
    }
    if (c.facts.length > 0) lines.push('');
    lines.push(c.notes, '');
  }
  writeFileSync(REPORT_PATH, lines.join('\n'));
  console.log(`\nreport: ${REPORT_PATH}`);
  if (count('REFUTED') > 0) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.env['KILO_SPIKE_KEEP'] !== '1') rmSync(ROOT, { recursive: true, force: true });
    // node-pty keeps a handle open on a killed child.
    process.exit();
  });
