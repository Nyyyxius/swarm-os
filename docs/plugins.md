# Authoring swarm-os plugins

swarm-os plugins are **in-process, hot-loaded ESM modules** that extend the
server at runtime: they can react to events, expose MCP tools to agents, serve
HTTP routes, provide channel connectors (Slack/Telegram/…), schedule work, store
data, message teams, and ship scripts for the agents to run. Install / enable /
disable / uninstall happen live — no restart, no interruption of running teams.

> **Trust model — read this first.** A plugin runs inside the swarm-os Node.js
> process with the capabilities the operator grants it. This is **not a
> sandbox.** A plugin that runs `while (true) {}` freezes the server; one that
> calls `process.exit()` kills it. Only install plugins you trust — the same bar
> as any code you `node`-run on your box. The host protects you against
> *accidental* crashes (a throw in a callback is caught, counted, and after a
> crash-loop the plugin is quarantined), not against malice.

> **Built-in features share this screen.** Beyond third-party plugins (folders
> under `/data/plugins`), six of swarm-os's own core features — IDE, Code graph,
> Board, Memory, Monitoring, Approvals — are managed from the same **Plugins**
> page, in a dedicated **BUILT-IN** section: enable / disable / uninstall /
> reinstall, live, without a restart. They stay compiled into the image (only
> their lifecycle is pilotable, not their code), so they are not authored like
> the plugins below. See **[builtin-features.md](./builtin-features.md)**.

---

## 1. Anatomy of a plugin

A plugin is a directory dropped under `/data/plugins/<name>/`:

```
/data/plugins/my-plugin/
  plugin.json          # manifest (required)
  package.json         # optional — npm deps
  node_modules/        # optional — installed deps (bundled or npm-installed)
  dist/index.js        # ESM entry (manifest.main), or index.js at the root
  agent/               # optional — scripts shipped to agents (agentAssets.dir)
```

### `plugin.json` manifest

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "displayName": "My Plugin",
  "description": "What it does.",
  "main": "dist/index.js",
  "apiVersion": 1,
  "capabilities": ["events", "mcp-tools", "http-routes"],
  "configSchema": {
    "type": "object",
    "properties": {
      "apiToken": { "type": "string", "format": "password", "title": "API token" }
    },
    "required": ["apiToken"]
  },
  "agentAssets": { "dir": "agent" },
  "connectors": [
    { "type": "my-channel", "label": "My Channel", "schema": { "type": "object", "properties": {} } }
  ]
}
```

| Field          | Notes |
|----------------|-------|
| `name`         | `^[a-z][a-z0-9-]{1,40}$`. Prefixes your routes/tools/events. Cannot be a reserved name (`team`, `swarm`, `discord`, `plugins`, `api`, `ws`, `health`, `info`, `ide`, `hooks`, `metrics`, `orchestrators`, `sessions`, `roles`, `settings`, `backup`, `preambles`). |
| `version`      | semver. Also the ESM cache-buster key. |
| `main`         | Relative path to the ESM entry (`.js`). No absolute paths, no `..`. |
| `apiVersion`   | Integer. Enable is refused if `apiVersion > HOST_API_VERSION` (currently `1`). |
| `capabilities` | What the plugin *requests*; the operator *grants* a subset in the UI. |
| `configSchema` | Optional flat JSON-Schema subset → auto-generated config form + validation. |
| `agentAssets`  | Optional `{ dir }` copied into the workspace for agents to run (see §7). |
| `connectors`   | Optional channel connector declarations (see §6). |
| `uiPanels`     | Optional UI panels rendered by the SPA as iframes (see §5, *UI panels*). |

### Entry point

```ts
import type { SwarmPlugin, SwarmPluginApi } from '@swarm-os/plugin-sdk';

const plugin: SwarmPlugin = {
  activate(api: SwarmPluginApi) {
    // register everything here; the host tears it down for you on disable
  },
  deactivate() {
    // optional — the DisposableStore already covers anything registered via api.*
  },
};
export default plugin;
```

`activate(api)` must return within **10 s** (it may be async). `deactivate()` (if
present) gets **5 s**. Everything you register through `api.*` returns a
`Disposable` **and** is auto-added to the plugin's teardown set, so a plugin that
never implements `deactivate()` is still fully cleaned up.

---

## 2. Language & dependencies

- **JavaScript ESM only.** Author in TypeScript if you like, but **pre-compile to
  JS before packaging** — the host `import()`s `manifest.main` as-is (there is no
  TypeScript/toolchain in the runtime image).
- **No native modules.** The runtime image has no compiler; a plugin requiring a
  native addon fails cleanly at `activate()` (recorded in `last_error`).
- **npm deps** are resolved from the plugin's own `node_modules` (standard ESM
  upward resolution). When installing from npm/git/upload, the host runs
  `npm install --omit=dev --no-audit --no-fund --ignore-scripts` inside the
  plugin folder. `--ignore-scripts` means legitimate postinstall steps are
  skipped — pre-build anything that needs them.
- **zod is v4.** Do **not** bundle your own zod for MCP schemas — the SDK server
  validates tool schemas with *its* instance, so build them with `api.zod`
  (`api.zod.string()`, `api.zod.object(...)`, …). zod v4's API differs from v3.
- Types come from **`@swarm-os/plugin-sdk`** (a devDependency; types-only, no
  runtime dependency on the server).

---

## 3. Lifecycle, crash isolation & epochs

| Transition | What happens |
|-----------|--------------|
| **enable** | Re-validate manifest → `import(main + '?v=<version>-<now>')` → `activate(api)` (10 s timeout). Failure → status `error`, `last_error`, HTTP 422; partial registrations are rolled back. |
| **disable** | Bump the plugin's **epoch** → `deactivate()` (5 s) → dispose everything in reverse order → remove from all registries. Instant and complete: registries are consulted per-request, so a disabled plugin's routes 404 and its tools vanish at once. |
| **reload** | Used after a permissions/config change. New MCP tools are swapped in *before* the old are removed to minimise the "unknown tool" window an agent might see mid-work. |
| **crash-loop** | Every callback runs through the host `guard()`. A throw (sync) or rejection (async) is logged, written to `last_error`, and counted. **≥5 crashes / 60 s → auto-disable** (status `crashed`) with a persisted exponential backoff; boot skips a plugin whose quarantine window is still open. |
| **epoch** | Each activation carries an epoch token. A callback still in flight after `disable()` becomes a benign no-op; a *value-returning* façade call reached through a stale epoch throws a benign `PluginDisabledError` (swallowed, not counted) rather than silently returning `undefined`. |

**Consequence for authors:** don't fight teardown. Acquire external resources
(sockets, timers, watchers) **through the API** (`api.schedule.*`,
`api.http.*`, `api.connectors.*`) so they're disposed for you. A raw socket you
open yourself won't be closed by the host — though the plugin still goes inert
(registries emptied, epoch bumped) after disable.

### ESM cache

The host never evicts the ESM module cache, so each enable leaks a bounded few
tens of KB (the module graph of that version). The cache-buster
(`?v=<version>-<Date.now()>`) guarantees a fresh module on every enable. This is
an accepted, documented trade-off — enable/disable are serialised by a per-name
lock so cycles can't race.

---

## 4. The API surface (`SwarmPluginApi`)

Every group is **capability-gated**: calling a group whose capability the
operator didn't grant throws a clear `PluginCapabilityError`. Materialised only
for `manifest ∩ granted`.

| Group | Capability | Highlights |
|-------|-----------|-----------|
| `log`, `zod`, `pluginName` | — | Always available. `zod` is the server's v4 instance. |
| `config.get()` / `config.onChange(cb)` | — | Read your validated config; subscribe to live changes (else the host reloads you on a config PUT). |
| `storage.kv` | `db-kv` | `get/set/delete/list(prefix)` string KV, namespaced to your plugin. |
| `storage.defineTable(ddl)` / `prepare(sql)` | `db-tables` | Private SQLite tables — names must start `plugin_<name'>_` (`name'` = name with `-`→`_`). |
| `events.on(kind, cb)` / `events.emit(subKind, payload)` | `events` / `events-emit` | Handlers dispatched async (off the emit path). Emitted kind is forced to `plugin.<name>.<subKind>` — you can't forge a core kind. |
| `teams` | `teams` | `list/get/create/destroy/spawnWorker/killWorker` — snapshots only, never `session_secret`. |
| `roles` | `roles` | `list/get/create/update/delete`. `schedule`/`scheduleMessage` are deprecated and forced to NULL — cadence lives in the `crons` entity, reachable via `crons` below. |
| `crons` | `crons` | `list/get/getByName/create/update/delete` on the agent crons (docs/crons-agents.md) — same entity, same validation as the `#/crons` screen. Provision your own cadences by upserting on `name` (see §4.3). |
| `messaging` | `messaging` | `sendToSession/sendToLead/broadcast/broadcastToLeads/readInbox`. `from` shows as `plugin:<name>`. |
| `mcp.registerTool(def)` | `mcp-tools` | Exposes `<name>.<tool>` to agents (see §5). |
| `http.registerRouter` / `registerPublicRouter` | `http-routes` / `http-public` | Dynamic Express routes (see §5). |
| `notify.send(input)` / `notify.custom({title, message, level?})` | `notify` | Fire the operator's notifier (Discord webhook, …). `custom` sends a free-form alert embed titled `[plugin:<name>] <title>` — the plugin name is injected by the host, never by the caller. `level` (`info` \| `warn` \| `critical`, default `info`) maps to the embed colour (green/yellow/red); `title` ≤ 200 chars, `message` ≤ 4000, both non-empty. No-op (logged) when no webhook is configured. |
| `schedule.cron(expr, cb)` / `interval(ms, cb)` | `schedule` | croner + interval; callbacks guarded, timers unref'd. |
| `connectors.register(type, provider)` | `connectors` | Provide a channel connector type (see §6). |
| `settings.instance()` | `settings-read` | Read-only instance settings. |
| `agentAssets.basePath` | `agent-assets` | Transport-aware base path of your copied `agentAssets.dir` (see §7). |
| `host.exec(input)` / `host.spawnJob` / `jobStatus` / `killJob` | `host-exec` | Run a command on the **host** over SSH — short (`exec`) or a detached long-running job (`spawnJob`, see §4.1). ⚠️ Arbitrary host code execution — full trust; `ssh` transport only. |

### 4.1 `host.exec` — run a command on the host

```ts
const { code, stdout, stderr, timedOut } = await api.host.exec({
  argv: ['git', 'status', '--porcelain'],  // program + args (element 0 is the binary)
  cwd: '/workspace/my-repo',               // optional; /workspace + /data → host paths
  timeoutMs: 30_000,                        // optional, default 30 000, capped at 120 000
  maxOutputBytes: 1_048_576,                // optional, default 1 MiB, capped at 8 MiB
});
```

Signature: `exec(input): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>`.

Semantics:

- **`argv` is run directly** — every element is POSIX-shell-quoted before it is
  handed to the remote shell, so an argument with spaces or quotes is passed
  verbatim; there is no shell word-splitting or glob expansion on your args.
  `argv` must be non-empty; `argv[0]` resolves on the host user's login `PATH`.
- **Exit handling** — a non-zero exit is a *normal* result (`code` is set, the
  promise resolves). The promise rejects only for an infrastructure failure
  (wrong transport, or the local `ssh` binary failing to spawn).
- **Timeout** — the remote command is wrapped in the host's `timeout(1)`
  (coreutils), so after ~`timeoutMs` the process is terminated **on the host**
  (SIGTERM, then SIGKILL after a short grace). This is required: killing the
  local `ssh` client alone does **not** stop the remote process — with no PTY and
  the ControlMaster mux keeping the master connection alive, it would otherwise
  run to completion. The local `ssh` is also killed as a backstop, and the call
  resolves with `timedOut: true` and `code: null`.
- **Output cap** — stdout and stderr are each captured up to `maxOutputBytes`;
  past that the stream is truncated with a `\n[output truncated at N bytes]`
  marker. Over-limit `timeoutMs`/`maxOutputBytes` inputs are **rejected**, not
  silently clamped.
- **`cwd`** — a container path under `/workspace` or `/data` is translated to its
  host equivalent (`hostWorkspaceRoot` / `hostDataDir`); any other path is used
  as-is (assumed host-native). No PTY is allocated (never interactive).

> **⚠️ TRUST MODEL.** `host-exec` is the single most powerful capability swarm-os
> exposes: it is **arbitrary code execution on the host machine**, running as the
> SSH user, with that user's full filesystem and network reach. It bypasses every
> other capability boundary — a plugin with `host-exec` can do anything the host
> user can. Grant it **only** to plugins whose code you have audited and trust
> absolutely. It is refused outright unless swarm-os runs with the `ssh` agent
> transport (`SWARM_OS_AGENT_TRANSPORT=ssh`): under the `local` transport there
> is no separate host to reach and the call rejects with a clear error.

#### Detached host jobs (`spawnJob` / `jobStatus` / `killJob`)

`host.exec` is for **short** commands: it runs in the foreground and is killed
when it exceeds `timeoutMs`. For work that runs for **minutes** and must OUTLIVE
the call — even a swarm-os restart — use the detached job trio (same `host-exec`
capability):

```ts
const { jobId } = await api.host.spawnJob({
  argv: ['bash', 'deploy/install.sh'],   // program + args (element 0 is the binary)
  cwd: '/workspace',                     // optional; /workspace + /data → host paths
});

// …later (poll on your own schedule — nothing polls for you):
const { running, code, stdoutTail, stderrTail } = await api.host.jobStatus({
  jobId,
  tailBytes: 16_384,                     // optional per-stream tail (default 16 KiB, cap 1 MiB)
});
if (!running && code !== 0) { /* failed — inspect stderrTail */ }

await api.host.killJob({ jobId });       // SIGTERM the whole process group, then SIGKILL
```

Signatures:

- `spawnJob(input): Promise<{ jobId: string }>` — `jobId` is a server-minted UUID.
- `jobStatus(input): Promise<{ running: boolean; code: number | null; stdoutTail: string; stderrTail: string }>`.
- `killJob(input): Promise<void>`.

Semantics:

- **Detachment.** The job runs under `setsid` in its own session, so closing the
  SSH ControlMaster mux never SIGHUPs it. Its bookkeeping (`pid`, `exit`, `stdout`,
  `stderr`) lives in `<hostDataDir>/host-jobs/<plugin>/<jobId>/` — on the `/data`
  bind mount, so it is readable from BOTH the container and the host and **survives
  a swarm-os restart** (re-`jobStatus` the same `jobId` after a restart).
- **Status.** The `exit` file is authoritative: once it exists the job is finished
  (`running:false`, `code` set) and the host is never touched again. While it is
  absent, liveness is a `kill -0` on the recorded pgid. A pgid that is gone with no
  `exit` file (a host reboot mid-job, or an unknown `jobId`) reports
  `{running:false, code:null}` — never a false "running" off a reused pid.
- **Kill.** `killJob` signals the whole **process group** (`kill -TERM -<pgid>`,
  grace, then `-KILL`), so grandchildren (a `pip`/`docker` a script spawned) die
  too — not just the top shell. It is idempotent: an already-finished or
  never-spawned job is a no-op.
- **No auto-GC.** Jobdirs are not garbage-collected (this is a handful of
  provisioning runs, not a queue); purge `<hostDataDir>/host-jobs/` yourself if
  needed. `deactivate()` does **not** kill running jobs — they are detached by
  design (keep the `jobId` in your KV to reattach).
- **Transport.** Like `host.exec`, requires the `ssh` transport; rejects under
  `local`.

### 4.2 `storage.defineTable` / `storage.prepare` — private SQLite tables

`db-kv` covers a string key-value store; `db-tables` (a **separate** capability)
gives you real relational tables on the server's own SQLite database, confined to
a private namespace. Every object you create is prefixed `plugin_<name'>_` where
`name'` is your plugin name with `-` → `_` (a bare hyphen is an invalid SQL
identifier, so `slack-bridge` → `plugin_slack_bridge_`). That is exactly the
prefix the uninstall purge drops, so your tables never outlive a
`DELETE …?purge=true`.

```ts
// DDL — one CREATE, idempotent, entirely inside your prefix.
api.storage.defineTable(
  'CREATE TABLE IF NOT EXISTS plugin_myplugin_events (id INTEGER PRIMARY KEY, at TEXT, kind TEXT)',
);
api.storage.defineTable(
  'CREATE INDEX IF NOT EXISTS plugin_myplugin_events_at ON plugin_myplugin_events(at)',
);

// DML — prepared once, then run/get/all with named (@x) or positional (?) params.
const insert = api.storage.prepare('INSERT INTO plugin_myplugin_events (at, kind) VALUES (@at, @kind)');
insert.run({ at: new Date().toISOString(), kind: 'login' });

const recent = api.storage
  .prepare<{ since: string }, { kind: string }>('SELECT kind FROM plugin_myplugin_events WHERE at > @since')
  .all({ since: '2026-01-01' });
```

**`defineTable(ddl)`** accepts exactly one `CREATE TABLE` / `CREATE [UNIQUE]
INDEX` / `CREATE TRIGGER` statement — the object types the purge knows how to
drop. It is compiled with `.prepare()` (not `.exec()`), so a **single statement**
is enforced: a trailing `; DROP TABLE roles` is rejected. The statement may not
reference any table outside your prefix (so `CREATE TABLE … AS SELECT … FROM
roles` and triggers wired onto core tables are refused), and the object it
actually creates is verified — inside a transaction that rolls back on any
violation — to sit under your prefix (both its own name and the table it attaches
to). `CREATE VIEW`/`VIRTUAL`/`TEMP`, `PRAGMA`, `ATTACH`, `DROP` and `ALTER` are
all rejected.

**`prepare(sql)`** compiles one DML statement (`SELECT` / `INSERT` / `UPDATE` /
`DELETE` / `REPLACE` / `WITH`) and returns a safe `{ run, get, all }` projection —
never the raw better-sqlite3 handle. `PRAGMA`, `ATTACH`/`DETACH`, `VACUUM`, DDL
and explicit transactions (`BEGIN`/`COMMIT`) are refused, and the statement may
reference **only** tables under your prefix — reads and writes to any core table
(`roles`, `plugins`, …) or another plugin's tables throw. A statement you hold
across `disable()` becomes inert: the next `run/get/all` raises a benign
`PluginDisabledError` rather than touching the DB.

> Limits (documented, not a sandbox — plugins are trusted in-process code). The
> table guard is a conservative identifier scan: an identifier that merely
> *collides* with a forbidden table name (e.g. a column literally named `roles`)
> is rejected too, and the `ATTACH` ban is an anti-accident guard. The prefix is
> textual — `plugin_a_` is a prefix of `plugin_a_b_` (plugin `a-b`), the same
> ambiguity the purge carries; avoid plugin names where one is a `<other>-…`
> extension of another.

### 4.3 `crons` — provision your own cadences

A plugin that needs an agent woken on a schedule declares the cron itself rather
than asking the operator to fill the `#/crons` form. The entity is the shared
one (docs/crons-agents.md): what you create shows up on that screen, reports its
next fire there, and can be paused there.

Reconcile by **name** at every `activate()` — the name is unique instance-wide
(it is also the `cron:<name>` sender of the delivered messages), so it is the
stable identity across redeploys:

```ts
const wanted = {
  name: 'my-plugin-open',         // prefix with your plugin name
  roleId,                         // the TARGET is a role, not a session
  schedule: '30 9 * * 1-5',       // exactly 5 fields, server timezone
  action: 'message' as const,
  message: 'market open — {{now}}',
};

const found = api.crons.getByName(wanted.name);
if (!found) {
  await api.crons.create(wanted);
} else if (found.schedule !== wanted.schedule || found.message !== wanted.message) {
  await api.crons.update(found.id, { schedule: wanted.schedule, message: wanted.message });
}
```

- **Diff before writing.** Each mutation re-arms the scheduler and bumps
  `updatedAt`; an unconditional `update` on every activation makes the cron look
  permanently edited. `create` on an existing name **throws** (unique) instead of
  adopting the row — `getByName` first is not optional.
- **Validation is the operator's.** 5-field expression (a 6-field per-second form
  is refused), known `roleId`, `message` required for a `message` cron,
  `scriptPath` + `interpreter` — contained under the workspace/data roots —
  required for a `script` cron. A refused write throws with the field-level
  reason.
- **`nextRun` is read off the armed job**, and is `null` whenever no fire is
  coming (paused, cadence disabled instance-wide). Test `paused`, not `nextRun`,
  to know whether a cron is switched off.
- **No ownership.** Operators see and can edit or delete your crons, and you see
  theirs. Prefix your names so the origin of a cadence is legible.
- **Degraded boot.** If the crons subsystem failed to start, every method throws a
  named error — the same boot where `/crons` is not mounted at all.

---

## 5. MCP tools & HTTP routes

### MCP tools

```ts
api.mcp.registerTool({
  name: 'ping',                    // exposed to agents as `<plugin>.ping`
  title: 'Ping',
  description: 'Returns a greeting.',
  leadOnly: false,                 // true → only the team lead may call it
  inputSchema: { message: api.zod.string().optional() },
  outputSchema: { reply: api.zod.string() },
  handler: (args, ctx) => ({ reply: `pong: ${args.message ?? ''} (from ${ctx.sessionName})` }),
});
```

- `ctx` is a **projection**: `orchestratorId/Name`, `sessionId/Name`, `role`,
  `isLead` — never the live handles or `session_secret`.
- Tools register into the single `team-comms` MCP server, so the per-session
  `mcp.json` covers them with no config change. **Sessions already running** pick
  up new tools only on their next restart/resume (the transport is stateless);
  the host broadcasts an informational note to leads when a plugin's tool set
  changes.
- Because there is no MCP server *per plugin*, an agent told to "use the
  `<name>` MCP" finds nothing — the tool is `<name>.<tool>` inside `team-comms`.
  Every session preamble therefore ends with a **Plugin tools** section listing
  what is registered at spawn time, with `title` as the label. It is appended
  after the default and **before** any role-supplied preamble, so an operator's
  custom text cannot hide the swarm's own capabilities
  (`modules/orchestrator/preamble.ts` → `buildPluginToolsSection`). Give each
  tool a `title` that reads on its own: it is the only description an agent sees
  before opening the tool definition. `leadOnly` tools are omitted from worker
  preambles.

### HTTP routes — two zones

```ts
const router = api.http.createRouter();       // use the SERVER's express, not your own
router.get('/hello', (_req, res) => res.json({ ok: true }));
api.http.registerRouter(router);              // → /plugin-api/<name>/hello  (auth required)

const pub = api.http.createRouter();
pub.post('/webhook', (req, res) => { /* verify signature over req.rawBody */ res.sendStatus(200); });
api.http.registerPublicRouter(pub);           // → /public/plugins/<name>/webhook  (no auth)
```

- **Authenticated zone** `/plugin-api/<name>/*` — mounted after the
  `X-Auth-Token` gate.
- **Public zone** `/public/plugins/<name>/*` — mounted after the boot gate but
  **before** auth (inbound webhooks carry no token). **You must verify inbound
  requests yourself** (HMAC signature, etc.).

#### Raw body for webhooks

Slack/Stripe/GitHub sign the **exact wire bytes**, which `JSON.parse` discards.
The server captures them for you: use **`req.rawBody`** (a `Buffer`) to compute
the HMAC, then read the parsed `req.body` for the data. Note: only JSON bodies
are parsed — `x-www-form-urlencoded` bodies are left intact with `req.body`
undefined (read `req.rawBody`).

A route error never crashes the server: it's caught, charged to your crash
counter (epoch-aware), and answered as `500 { error: 'PLUGIN_ERROR', plugin }`.

### UI panels (`uiPanels`, feature B.3)

A plugin can surface **pages** in the swarm-os SPA. Each declared panel becomes a
navigation entry (in the **Plugins** page, under the plugin's detail) that opens
the plugin's page in a full-screen **iframe**. This is a v1: the panel is a plain
HTML page **you serve** from your authenticated HTTP zone — swarm-os does **not**
load a third-party JS bundle and does **not** inject React components.

**Manifest schema** — `uiPanels` is optional (default `[]`):

```json
"uiPanels": [
  { "id": "demo", "title": "Echo Demo", "path": "panel" }
]
```

| field   | rule |
| ------- | ---- |
| `id`    | slug `^[a-z][a-z0-9-]*$`, **unique** within `uiPanels`; also the SPA route segment |
| `title` | navigation label — non-empty, ≤ 80 chars |
| `path`  | **relative** path under your authenticated zone — no absolute path, no `..` (same anti-traversal rigour as `main`) |

`path` resolves to `/plugin-api/<name>/<path>`, so you serve the page from a
normal authenticated route:

```ts
const router = api.http.createRouter();
router.get('/panel', (_req, res) => res.type('html').send('<!doctype html>…'));
api.http.registerRouter(router);        // → GET /plugin-api/<name>/panel
```

**Lifecycle — enabled only.** Panels are surfaced in `PluginView.uiPanels` **only
while the plugin is enabled**. A disabled plugin's `/plugin-api/*` routes are torn
down (they 404), so no navigation entry is shown for it.

**Iframe authentication.** An `<iframe src="/plugin-api/<name>/…">` cannot send
the `X-Auth-Token` header the REST client uses. The SPA therefore mirrors the
token into a cookie:

```
swarm_os_token=<token>; Path=/plugin-api/; SameSite=Strict
```

and the server's auth gate accepts that cookie **as an alternative to the header,
but only for requests under `/plugin-api/`** (belt-and-suspenders with the
cookie's own path scope). Rationale:

- The swarm-os token grants full API access, so we keep it **out of URLs** (a
  `?token=` query would leak via referrer / browser history / access logs). A
  path-scoped cookie avoids that.
- `SameSite=Strict` blocks cross-site attachment ⇒ CSRF-safe; `Path=/plugin-api/`
  means the browser never sends it to `/orchestrators`, `/plugins`, etc.
- No `Secure` flag: swarm-os is commonly served over plain http (loopback /
  Tailscale), where a `Secure` cookie would silently fail to store.

A **same-origin** `fetch('./data')` from inside your panel automatically carries
this cookie, so your panel's own authenticated calls just work.

**Sandbox.** The iframe is rendered with
`sandbox="allow-scripts allow-same-origin allow-forms"` and
`referrerpolicy="no-referrer"`. `allow-same-origin` is required for the panel's
own `/plugin-api` fetches to carry the cookie; combined with `allow-scripts` it
means the panel runs with **same-origin privileges** (it can reach the app's
`localStorage`, where the token lives). That is acceptable because **plugins are
already fully-trusted in-process code** (they run in the server process, can hold
`host-exec`, etc.) — a UI panel does not widen that trust boundary. Do not install
plugins you would not already trust with the host. `allow-popups` and
`allow-top-navigation` are intentionally omitted.

**Limits (v1).** No third-party JS bundle, no injected React components — a panel
is an iframe to a page you serve. Richer host↔panel integration is future work.

---

## 6. Channel connectors

A **connector** binds a team's lead to an external channel (Discord, Slack,
Telegram, any chat). A role carries **any number of connections, of any type**;
each connection has a stable server-minted `id` (`cn_…`). When a team of that
role is created, resumed or restarted, the host subscribes **every enabled
connection** to its type's provider, keyed by `(orchId, connectorId)`. Inbound
human messages land in the lead's inbox; the lead answers with the generic
`connector.send` MCP tool, which calls your provider.

Every platform is a plugin implementing the **same contract (v2)** as the
built-in Discord connector (`packages/server/src/modules/discord/connector.ts`
is the reference implementation). Official connector plugins live in
`plugins/<name>/` at the repo root and are installed like any plugin (§9).

### 6.1 Declaring a type

Declare the type(s) in the manifest so the UI can render the connection form and
mask secrets. The schema is the flat subset of §8; two rendering hints are
connector-friendly: `format: 'url' | 'textarea'` and `x-helpUrl` (an `https://`
link shown next to the field). Exclusive modes (e.g. Socket Mode vs HTTP) are
**separate types**, not conditional fields.

```json
"connectors": [{
  "type": "slack",
  "label": "Slack (Socket Mode)",
  "schema": {
    "type": "object",
    "properties": {
      "appToken":  { "type": "string", "format": "password", "title": "App token (xapp-)" },
      "botToken":  { "type": "string", "format": "password", "title": "Bot token (xoxb-)" },
      "channelId": { "type": "string", "title": "Channel ID", "x-helpUrl": "https://api.slack.com/apps" }
    },
    "required": ["appToken", "botToken", "channelId"]
  }
}]
```

### 6.2 What the host owns (you do not implement it)

Every connection also carries common fields the **host** enforces, so a
provider never re-implements them:

| Field | Default | Enforced by the host |
|---|---|---|
| `label` | — | shown in the UI, in `connector.list` and in the lead's preamble |
| `enabled` | `true` | a disabled connection is never subscribed (secrets kept) |
| `inbound` | `true` | `false` → `pushToLeadInbox` refuses everything |
| `notify` | `'all'` | which system notifications reach this connection (`'all' \| 'none' \| kind[]`) |
| `approvals` | `true` | post approval cards on this connection |
| `access` | `{}` | **author allow-list, fail-closed**: `allowedUserIds` (comma-separated platform user ids) or `allowAll: true`. An empty list lets NOTHING in — no inbox delivery, no approval decision. |

Connections that existed before v2 were migrated ONCE with `allowAll: true` (the
UI shows a warning); every new connection starts closed. Exception: a connection
a plugin writes through `api.roles.create/update` without `id` and without
`access`, on a type that is not a registered v2 provider, is trusted
(`allowAll`) — a v1 provider reports no author ids. Pass `access` explicitly to
choose otherwise.

### 6.3 The provider contract (v2)

```ts
api.connectors.register('slack', {
  apiVersion: 2,
  capabilities: { threads: true, reactions: true, buttons: true, maxMessageLength: 3900 },

  async subscribe(binding, sub) {
    // binding = { orchId, connectorId, type, label?, config }
    // ONE subscription per connection: key your state by
    // `${binding.orchId}:${binding.connectorId}`. Pool shared resources (one
    // socket per app token) yourself and refcount them per connection.
    //
    // On each inbound human message:
    if (!sub.isAuthorAllowed?.(event.user)) return;           // optional early reject
    const r = sub.pushToLeadInbox(text, {
      from: `slack:${userName}`, messageId: event.ts, threadId: event.thread_ts,
      authorId: event.user, authorName: userName,
      attachments: [{ name, url, contentType, size }],
    });
    if (r.delivered) { /* post your « seen » ack (⏳) */ }
    // A reply / reaction / button on an approval card:
    const d = sub.tryResolveApproval?.({ via: 'button', approvalId, actionId, authorId, authorName });
    // → { consumed, confirmation?, refused? }  (never push a consumed decision)
  },
  async unsubscribe(orchId, connectorId) { /* detach THIS connection only */ },
  async stopAll() { /* tear everything down (plugin disabled) */ },

  async send(orchId, connectorId, { text, threadId, replyTo }) {
    return { messageId, threadId };               // or null when it cannot post
  },
  async react(orchId, connectorId, messageId, emoji, threadId) {},          // capabilities.reactions
  async createThread(orchId, connectorId, { name, fromMessageId }) {        // capabilities.threads
    return { threadId, threadName };
  },
  async notify(orchId, connectorId, notification, binding) { return true; }, // native system notification
  async postApproval(orchId, connectorId, prompt) { return { messageId }; }, // approval card
  async settleApproval(orchId, connectorId, messageId, outcome) {},          // close a card decided elsewhere
  status(orchId, connectorId) { return 'ready'; },  // 'connecting' | 'ready' | 'error' | 'unbound'
  failure(orchId, connectorId) { return null; },    // why it is in 'error' (shown in the roles UI)
  async validate(config) { return { ok: true, identity: 'bot @swarm' }; },  // « TEST » button
});
```

Only `apiVersion`, `capabilities`, `subscribe`, `unsubscribe`, `stopAll` and
`send` are required. Optional methods are detected by presence: a missing `react`
makes `connector.react` answer `UNSUPPORTED_CAPABILITY` for your type.

**Status.** Keep a broken connection bound and report it: `status()` →
`'error'` and `failure()` → a clear, secret-free reason (« invalid bot token »,
« the bot is not a member of the channel »). The roles page shows it next to
the connection (`GET /roles/:id/connectors/status` → `errors`). Do not throw
from `subscribe` for a configuration problem: a throw counts as a crash.

**Inbound.** The host stamps `connectorId` and `sourceKind = <type>` on every
message (you cannot forge them), applies `inbound` and the allow-list on
`meta.authorId` **before** delivery, and wakes the lead. `team.read_inbox` then
exposes `source = { kind, connector_id, connector_label, message_id, thread_id,
thread_name, author_id, author }` so the lead answers in the right place.

**Outbound (MCP).** The lead uses `connector.list`, `connector.send`
(`connector_id` optional when the team has a single connection able to post,
`AMBIGUOUS_CONNECTOR` otherwise), `connector.react` and `connector.create_thread`.
Long text is **chunked by the host** at `capabilities.maxMessageLength` (never
inside an open code fence) — `send` always receives a text that fits. If a
chunk fails after others were posted, the agent gets the ids already posted
and where the rest starts; a provider that splits a text further should refuse
the same way (`plugins/slack`: `SLACK_PARTIAL_SEND`). Platform-
specific extras (file upload, Block Kit…) remain your own MCP tools
(`<plugin>.<tool>`). The legacy `discord.*` tools are deprecated aliases.

**System notifications** (`session.waiting`, `session.approval_requested`,
`orchestrator.ended`, `session.exit_anomaly`, `session.budget_exceeded`) are
fanned out to every connection whose `notify` covers them: your `notify` when
implemented (return `false` if nothing was delivered), else a formatted text
through `send`. One failing connection never blocks the others (each call is
time-bounded); when no connection delivers, the instance notifier
(`SWARM_OS_DISCORD_WEBHOOK_URL`) is the fallback — except for a kind that an
enabled connection deliberately left out of an explicit `notify` list (e.g.
everything but `session.waiting`): that kind is dropped, not re-routed to the
instance channel. `notify` may be called after
the team was detached (`orchestrator.ended`): use `binding.config` when you can
deliver without a live subscription (a webhook).

**Approvals.** The card is posted on every connection with `approvals` on. The
host builds the text once and picks the rendering from your capabilities —
`buttons` > `reactionDecisions` (you forward ✅ ♾️ ❌ reactions) > a native
reply — and passes `prompt = { approvalId, text, render, actions: [approve,
approve_always, deny], summary, orchestratorName, sessionName }`. A connection
with `inbound: false` receives `render: 'none'` (informational card, no
controls) and the host refuses any decision coming from it. Carry
`approvalId` (or rely on the returned card `messageId`) in your button payload.
When a button or reaction decision passes BOTH `approvalId` and `messageId`,
`messageId` must be the id `postApproval` returned on THIS connection (two
connections of a team may carry the same approval on one channel).
Report every decision with `sub.tryResolveApproval({ via, messageId |
approvalId, text?, emoji?, actionId?, authorId, authorName })`: the host checks
the card belongs to this connection, refuses an author outside the allow-list
(`{ consumed: true, refused: true }`), resolves (first decision wins; a late one
answers « déjà traitée ») and calls `settleApproval` on the other open cards.

### 6.4 Free behaviour

- **Retroactive wiring:** enabling your plugin while teams run wires EVERY live
  connection of your type. Disabling detaches them (via `stopAll`).
- **Hot re-wire:** editing a role re-wires its live teams differentially — new
  connections are subscribed, removed/disabled ones unsubscribed, and those whose
  config changed (a new token) unsubscribed then re-subscribed. Allow-list,
  `inbound`, `notify` and label changes apply without a re-subscribe.
- **Password masking:** `format:'password'` fields are returned as the sentinel
  `•••` on read and preserved on write **from the connection with the same id**.
  A connection whose provider is not registered (plugin disabled) is shown
  read-only and kept verbatim on save.
- **Crash isolation:** every method of your provider runs inside the host's
  `guard()`; a throw is charged to the quarantine counter and reads as "failed".

### 6.5 Security obligations of a connector plugin

The host enforces the allow-list, the `inbound` switch and the approval rules,
but it can only act on what your provider reports. **Connector plugins are
trusted code** (like every plugin: they can also message any lead through
`api.messaging`, report any `authorId`, or call `tryResolveApproval` with an
approval id they received). In return, a connector MUST:

- **Ignore its own messages and other bots'.** Never push (nor resolve an
  approval from) a message posted by your bot, a webhook, or another bot;
  otherwise an agent could answer « oui » to its own approval card through
  `connector.send({ reply_to })` and approve itself.
- **Report a stable, unforgeable `authorId`** — the platform's immutable user
  id (Discord snowflake, Slack `U…`/`W…`, Telegram numeric id, the number of a
  Google Chat `users/<id>`), never a
  display name, nick or e-mail the user can change. The allow-list compares it
  verbatim.
- **Validate every id an agent hands you** in `send` / `react` /
  `createThread`: `threadId` must be a thread of THIS connection's channel (not
  the channel itself, not another channel the bot can see), `replyTo` /
  `messageId` must belong to that channel. Refuse otherwise: throw an error
  marked `connectorRefusal: true`
  (`Object.assign(new Error('THREAD_NOT_IN_CHANNEL: …'), { connectorRefusal: true })`).
  The host returns its message to the agent and does NOT charge it to your
  crash counter (any other throw is a crash: five in 60 s quarantine the
  plugin).
- **Restrict mentions** on everything you post (no `@everyone`/`@here`/group
  pings, no `<!channel>`): the text comes from agents and from other platforms.
- **Honour `unsubscribe`** and drop the subscription object; a revoked
  subscription is refused by the host anyway (`reason: 'revoked'`).
- **Keep secrets out of logs** and never echo a config value back to a user.

### 6.6 Legacy contract (v1)

A provider without `apiVersion: 2` (`subscribeOrch(config, sub)`,
`unsubscribeOrch(orchId)`, `stopAll()`, optional `sendToOrchChannel(orchId,
text)`) keeps working: the host wraps it into the v2 contract. Limits: ONE
connection of that type per team (a second one is refused, status `error`), no
system notifications, `send`/approval cards only through `sendToOrchChannel`, and
inbound messages without `authorId` are accepted only on an `allowAll`
connection. `tryConsumeApprovalReply` / `tryConsumeApprovalReaction` remain as
façades over `tryResolveApproval`.

The built-in `discord` type is registered by the host with the same contract —
your types sit alongside it in the same role UI. A **new** connection of a type
with no registered provider is rejected with `422 UNKNOWN_CONNECTOR_TYPE`.

`examples/plugins/slack-bridge/` is a minimal teaching example on the **v1**
contract (one Socket Mode connection per team — not production-grade). For
Slack in production, install the official plugin **`plugins/slack/`** (v2,
one socket per app token). Both declare the type `slack`: enable only one.

**One plugin per type.** A connector type already provided by another active
plugin cannot be taken over: the second plugin's enable fails (HTTP 422, its
`last_error` names the plugin that owns the type) and the owner keeps it. A
plugin re-registering its own type (reload) is fine.

---

## 7. Agent assets

A plugin can ship scripts/CLI for the **agents themselves** to run (in addition
to MCP tools). Declare `agentAssets: { dir: "agent" }` (capability
`agent-assets`); on enable the host copies that folder into the workspace,
preserving execute bits; on disable/uninstall it removes it.

Because the relative path depends on the agent's cwd and transport, the host
gives you the resolved, transport-aware absolute directory via
`api.agentAssets.basePath`. **Announce your scripts to leads yourself** (e.g.
`api.messaging.broadcastToLeads(...)` at activate, and/or a `<name>.help` MCP
tool) using that base path — there is no preamble/skill injection. Required
interpreters (bash/node/python) must exist in the agents' environment.

---

## 8. Config & secrets

`configSchema` is a flat JSON-Schema subset: `type: object` with
`string | number | boolean | enum` props, plus `required`, `default`, `title`,
`description`, `format: 'password' | 'url' | 'textarea'` (string props; only
`password` changes behaviour, the other two are rendering hints) and
`x-helpUrl` (an `https://` help link). It drives the auto-generated form and
validates `PUT /plugins/:name/config`.

Password fields (`format: 'password'`, string only): **GET** returns the
sentinel `•••`; a **PUT** that echoes the sentinel back keeps the stored secret.
The same mechanic protects connector password fields. Config is redacted in logs.

---

## 9. Installing

| Source | How |
|--------|-----|
| **dir / drop** | Copy the folder into `/data/plugins/<name>/`, then `POST /plugins/scan` (or the UI "Scan" button). |
| **upload** | `POST /plugins/upload?name=x` with a `.tgz` (npm-pack format), `Content-Type: application/gzip` (≤ 50 MB). |
| **npm** | `POST /plugins/install { source:'npm', spec }` — the host `npm pack`s the spec, then extracts + installs deps (avoids the sibling-hoist trap). |
| **git** | `POST /plugins/install { source:'git', url, ref?, subdir? }` — shallow clone; the repo must commit compiled JS (no build at install). `ref` is a **branch or tag**, never a SHA (`--depth 1 --branch`). With `subdir` the plugin lives in a **subdirectory** of the repo: only `<clone>/<subdir>` is copied and becomes the plugin root (its `plugin.json` at the top); a `..`/absolute subdir is rejected, and a missing `plugin.json` in the subdir errors clearly. Upgrade re-clones and re-copies the SAME `url`/`ref`/`subdir`. |
| **marketplace** | Reserved (`source_kind='registry'`, `GET /plugins/catalog`) — not yet implemented. |

**Upgrade** re-fetches the source (`npm`/`git` re-pull `source_ref`; `dir`
re-scans; `upload` returns 409 — send a fresh upload). **Uninstall**
(`DELETE /plugins/:name`) disables first, removes the folder + agent assets, and
drops the row; `?purge=true` additionally drops the plugin's KV, config, and
every private `plugin_<name'>_*` table so a later reinstall starts clean.

---

## 10. Examples

- **`examples/plugins/echo/`** — dependency-free: re-emits `mailbox.message` as
  `plugin.echo.seen`, a private KV counter, an interval heartbeat, an
  `echo.ping` MCP tool, an authenticated `/plugin-api/echo/hello` route, a
  `uiPanels` demo page served at `/plugin-api/echo/panel` (§5, *UI panels*), and
  a `configSchema` with a masked password field.
- **`plugins/slack/`** — the **official Slack connector** (contract v2, not an
  example: install it like any plugin, see its README in French). Socket Mode
  with ONE connection per app token shared by every connection and team
  (refcounted pool, routing by channel, fan-out), Markdown → mrkdwn with mass
  mentions defused, thread / message ids checked against the bound channel,
  Block Kit approval cards (buttons, ✅ ♾️ ❌ reactions, reply in the card's
  thread), system notifications, status with a clear `failure()` reason,
  watchdog + catch-up after a reconnection, « TEST » button. Its tests mock the
  Slack SDKs (`plugins/slack/test/`, Vitest project `plugins`).
- **`plugins/google-chat/`** — the **official Google Chat connector** (contract
  v2, README in French with the Google Cloud setup). Pub/Sub streaming pull, so
  no public URL: ONE pull per subscription shared by every connection and team
  (routing by space, fan-out), at-least-once delivery deduplicated, stale
  events aged out, Markdown → Chat text with `<users/all>` defused, thread /
  message names checked against the bound space, Cards v2 approval cards
  (buttons, reply in the card's own thread), card notifications, a private
  notice telling an unknown author their Google user id, status with a clear
  `failure()`, « TEST » button. No `react` (the Chat API only lets users add
  reactions). Its tests mock the Google SDKs (`plugins/google-chat/test/`).
- **`examples/plugins/slack-bridge/`** — a minimal Slack channel connector on
  the **v1** contract (one Socket Mode connection per team, so events are
  split between teams sharing an app): inbound channel → lead inbox and an
  outbound `slack-bridge.send` MCP tool. Kept as a teaching example; use
  `plugins/slack/` for production.
- **`examples/plugins/discord-agent/`** — a Discord channel bound to a permanent
  lead: inbound text *and* voice clips (OpenAI Whisper STT), the reply sent back
  in the same modality (TTS, OGG/Opus, no ffmpeg). Exercises `connectors`,
  `teams`/`roles` (it provisions its own lead), a `/plugin-api/discord-agent/status`
  diagnostic route, and a fail-closed allow-list of Discord user IDs.
- **`examples/plugins/gemini-api/`** — dependency-free Google Gemini bridge
  exposing nine MCP tools over the unified `/v1beta/interactions` endpoint: text
  (with Google Search grounding and JSON-schema output), multimodal
  understanding (`analyze_media` — image/audio/video/PDF, with automatic Files
  API upload past the inline cap), TTS, image generation *and* editing, music
  (Lyria), and video (Veo) as an **asynchronous job pair** (`generate_video` →
  `video_status`) whose record lives in KV so it survives a plugin reload. Shows
  the container ⇄ agent path translation in BOTH directions (agents hand paths
  back for vision), a concurrency semaphore rather than a serial queue, raw-PCM →
  WAV wrapping decided on the bytes, and readers that tolerate all three response
  schemas of an API mid-migration. It also demonstrates a **self-maintaining
  config form**: the plugin rewrites the `enum` of its own `plugin.json` from the
  provider's live model list, so five free-text fields render as always-current
  dropdowns. That works because `GET /plugins/:name` re-reads the manifest from
  disk on every request (`http/routes/plugins.ts:294-305`) — no rescan, no
  reload. If you copy the technique, copy its four invariants too (see the
  plugin's README): never write an EMPTY `enum` (the web form renders an
  unsettable `<select>`, even though the server ignores it), always keep the
  currently-stored value in the list (`validateConfig` rejects anything else and
  a config PUT carries every field), write the file atomically after re-parsing
  it (a truncated manifest takes the plugin down), and treat a read-only plugin
  directory as a supported opt-out rather than an error.
- **`examples/plugins/novelai/`** — dependency-free NovelAI bridge: a
  `novelai.generate_text` MCP tool returning Erato prose inline and a
  `novelai.generate_voice` tool writing TTS audio **into the workspace**. Shows
  container → agent path translation under the `ssh` transport, a serialised
  request queue with a shared deadline, `schedule`d token-expiry probing, and a
  `/plugin-api/novelai/status` route with a differential `?probe=voice` self-check.
