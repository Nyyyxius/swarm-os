/**
 * What opencode and its forks have in common — the spawn mechanics, without any
 * knowledge of which CLI, which vendor or which key is involved.
 *
 * Two adapters sit on top of it: `opencode.ts` (`sst/opencode`) and `kilo.ts`
 * (`Kilo-Org/kilocode`, a fork of it). Same TUI, same flags, same config JSON,
 * same control plane; the env var PREFIX, the credential and the model ids
 * differ, and those are the `OpencodeDialect` plus a handful of abstract
 * methods. Anything that is true of one CLI only belongs in its own file.
 *
 * The claims in the comments were PROVEN by executing the real binaries. Check
 * ids (`C1`, `C4`, …) point at `scripts/verify-opencode.report.md`; the same
 * ground is re-walked for Kilo in `scripts/verify-kilo.report.md`. A change here
 * lands on BOTH providers: re-run both spikes.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withModule } from '../../logger.js';
import type { EffortLevel, PermissionMode } from '../../config.js';
import type { ModelCatalogue } from './catalogue.js';
import { probeCliBinary } from './probe.js';
import { writeSessionFile } from './session-config.js';
import type {
  AgentProvider,
  ContextResetCommand,
  McpCleanupRequest,
  McpWriteRequest,
  McpWriteResult,
  PreparedSpawn,
  ProviderAvailability,
  ProviderCapabilities,
  ProviderModel,
  ProviderProbeContext,
  RuntimeInitOptions,
  RuntimeInitOutcome,
  SessionConfigRequest,
  SessionConfigResult,
  SpawnRequest,
} from './types.js';

// Historical module binding: every session-scoped event in this codebase is
// emitted under `module: session` and operators grep on that. Event NAMES are
// namespaced by provider id instead (`session.opencode_*`, `session.kilo_*`).
const log = withModule('session');

/**
 * Config key of the team-comms MCP server, and therefore the PREFIX of every
 * team tool as the model sees it (C2b). `team` is chosen over claude's
 * `team-comms` because opencode's mangling yields the tidier `team_team_whoami`
 * instead of `team-comms_team_whoami`.
 *
 * Changing this string silently renames every tool the agent is told to call.
 */
export const OPENCODE_MCP_SERVER_KEY = 'team';

/** MCP connect budget, in ms — `mcp.<key>.timeout` (report §"Config to generate"). */
export const OPENCODE_MCP_TIMEOUT_MS = 8_000;

/**
 * How opencode renames an MCP tool once it is exposed to the model: the server's
 * CONFIG KEY, an underscore, then the tool name with every `.` turned into `_`
 * (OpenAI-style function names forbid dots). Verified end to end in C2b —
 * `team.whoami` on a server keyed `swarm-team` arrived as
 * `swarm-team_team_whoami`; dashes in the key survive, dots do not.
 *
 * Exported because `modules/preambles/` MUST generate the role text from this
 * function rather than from the dotted names (Lot 6d — out of scope here).
 */
export function opencodeMcpToolName(
  tool: string,
  serverKey: string = OPENCODE_MCP_SERVER_KEY,
): string {
  return `${serverKey}_${tool.replace(/\./g, '_')}`;
}

/** File name of the durable role preamble, referenced from `instructions[]` (C3). */
export const OPENCODE_ROLE_FILE = 'SWARM_ROLE.md';

/**
 * Per-session HTTP control plane (C8). The TUI serves the full opencode API on
 * `--port` while staying an ordinary PTY, so it is BOTH the notification channel
 * (`GET /event` → `permission.asked` / `session.idle`) and an acknowledged
 * injection path (`POST /tui/append-prompt` + `/tui/submit-prompt`).
 *
 * Loopback only, and password-protected: the API can drive the agent and read
 * its whole transcript, and it is UNAUTHENTICATED unless
 * `OPENCODE_SERVER_PASSWORD` is set (C8). That is a security requirement, not an
 * option — on this deployment the agents run on a shared host.
 */
const CONTROL_HOSTNAME = '127.0.0.1';
/** Basic-auth user for the control plane (`<PREFIX>_SERVER_USERNAME`). */
const CONTROL_USERNAME = 'swarm';
/** Size of one adapter's port window — see `OpencodeDialect.controlPortBase`. */
export const OPENCODE_CONTROL_PORT_COUNT = 900;

/** Everything that differs between two CLIs of the family, as data. */
export interface OpencodeDialect {
  /**
   * Prefix of every env var the CLI reads (`OPENCODE`, `KILO`). A fork renames
   * them and IGNORES the original names without a word, so a wrong prefix is an
   * agent with no MCP and no role that looks perfectly healthy.
   */
  envPrefix: string;
  /** Sub-directory of `runtimeRoot` holding one directory per session. */
  sessionSubdir: string;
  /**
   * First port of this adapter's control-plane window. Each adapter has its own
   * cursor, so two adapters MUST NOT share a window: both would hand out the
   * same first port.
   */
  controlPortBase: number;
  /** Env var the CHILD reads the API key from. */
  apiKeyEnv: string;
  /** Env var of the SERVER the key falls back to when none is stored. */
  serverKeyEnv: string;
  /** npm package, for the "install it" hint. */
  npmPackage: string;
  /** CLI-specific switches, added to `secretEnv` as they are. */
  extraEnv: Readonly<Record<string, string>>;
  /** Operator-facing sentences: they name the vendor and the settings section. */
  text: {
    noConfigDir: string;
    noApiKey: string;
    /** Followed by `: <error>`. */
    keyUnreadable: string;
    noKeyConfigured: string;
  };
}

export interface OpencodeControlPlane {
  /** Port the TUI's HTTP API + SSE stream listen on. */
  port: number;
  /** Always loopback — of the machine the AGENT runs on (the host, under SSH). */
  hostname: string;
  username: string;
  password: string;
  /** Convenience base url for the future `/event` consumer. */
  baseUrl: string;
}

/** The four `XDG_*` roots that isolate one session's opencode state (C1). */
export interface OpencodeXdgDirs {
  config: string;
  data: string;
  cache: string;
  state: string;
}

/**
 * What the adapter remembers between its three phases. Keyed by the per-session
 * config dir, the only identifier present in BOTH `writeMcpConfig` (phase B.1)
 * and `buildSpawn` (phase B.2) — `SpawnRequest` carries no session id.
 *
 * Dropped in `removeMcpConfig` AND swept by `_sweepDeadSessions()` — the sweep
 * is not belt and braces, it is the load-bearing one. See its comment.
 */
interface OpencodeSessionState {
  sessionId: string;
  configDir: string;
  xdg: OpencodeXdgDirs;
  /** Container path of the preamble file, or null when there is no preamble. */
  rolePath: string | null;
  control: OpencodeControlPlane;
  /** team-comms url, recorded in phase B.1 for the inline config in B.2. */
  mcpUrl: string | null;
}

export interface OpencodeConfigInput {
  /** Fully-qualified model id, already through `cliModelId`. */
  model: string;
  /** AGENT-VISIBLE absolute path of the preamble file, or null when there is none. */
  instructionsPath: string | null;
  /** team-comms url (secret in the path), or null when MCP is not wired. */
  mcpUrl: string | null;
  mcpServerKey?: string;
  mcpTimeoutMs?: number;
}

/**
 * The exact JSON handed to the CLI through `<PREFIX>_CONFIG_CONTENT`
 * (report §"Config to generate"). Pure — unit-tested on its own.
 *
 * Two shapes that look like typos and are not:
 *   - the MCP discriminator is **`"remote"`**, NOT `"http"` (C2). `"local"` is
 *     the stdio flavour.
 *   - `"permission": "allow"` duplicates the `--auto` flag ON PURPOSE (C4).
 *     Each one alone was verified sufficient; belt and braces, because the
 *     failure mode of getting it wrong is a TUI frozen on an invisible
 *     `Allow once / Reject` dialog at 0 B/s, indistinguishable from idle.
 */
export function buildFamilyConfig(
  schema: string,
  input: OpencodeConfigInput,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    $schema: schema,
    model: input.model,
  };
  if (input.instructionsPath) {
    // Absolute path, and deliberately NOT `AGENTS.md` in the project: the role
    // must not depend on which repo the agent happens to work in, and the agent
    // must not be able to edit its own role out of a repo it can write to (C3).
    config.instructions = [input.instructionsPath];
  }
  config.permission = 'allow';
  if (input.mcpUrl) {
    config.mcp = {
      [input.mcpServerKey ?? OPENCODE_MCP_SERVER_KEY]: {
        type: 'remote',
        url: input.mcpUrl,
        enabled: true,
        timeout: input.mcpTimeoutMs ?? OPENCODE_MCP_TIMEOUT_MS,
      },
    };
  }
  return config;
}

export abstract class OpencodeFamilyProvider implements AgentProvider {
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly binary: string;
  abstract readonly capabilities: ProviderCapabilities;

  /** Everything that differs between two CLIs of the family. */
  protected abstract readonly dialect: OpencodeDialect;

  /** Per-session state, keyed by container config dir. See `OpencodeSessionState`. */
  private readonly _sessions = new Map<string, OpencodeSessionState>();

  /** Rotating cursor over the control-plane port window. */
  private _portCursor = 0;

  /** Live catalogue, or `null` for "pins only". See `useCatalogue`. */
  protected _catalogue: ModelCatalogue | null = null;

  /** Late-bound live catalogue — see `ClaudeProvider.useCatalogue`. */
  useCatalogue(catalogue: ModelCatalogue | null): void {
    this._catalogue = catalogue;
  }

  abstract models(): readonly ProviderModel[];

  abstract defaults(): { model: string; effort: EffortLevel; permissionMode: PermissionMode };

  /** The id handed to `--model`, provider prefix included. Never empty. */
  protected abstract cliModelId(model: string): string;

  /** The JSON handed to the CLI through `<PREFIX>_CONFIG_CONTENT`. */
  protected abstract buildConfig(input: OpencodeConfigInput): Record<string, unknown>;

  /** Stored key in clear, or `null`. May throw — see `resolveApiKey`. */
  protected abstract storedApiKey(): string | null;

  // ---------------------------------------------------------------------------
  // Credentials
  // ---------------------------------------------------------------------------

  /**
   * The ONE place the API key comes from (Lot 6b).
   *
   * Order: the `instance_settings` row first (masked in the UI, rotatable at
   * runtime), then `dialect.serverKeyEnv` as a fallback.
   *
   * WHY THE ROW WINS: this deployment runs 24/7 and is never recreated for a
   * config change. A key set from the UI must therefore beat whatever the
   * container happened to be started with — the opposite order would make the
   * masked field silently ineffective on any host that ever exported the env
   * var, which is the worst kind of bug: a form that accepts a value and
   * changes nothing.
   *
   * WHY THE ENV VAR STAYS: dev boxes and CI have no UI to type into and no
   * reason to seed a database. It is also the escape hatch if the row is ever
   * unreadable.
   *
   * READ ON EVERY CALL, never cached in a field — that is what makes a rotation
   * effective on the next spawn and what makes `probe()` change its mind
   * (availability has its own 60 s TTL upstream; a cache here would stack a
   * second, unbounded one on top and freeze the boot-time verdict forever).
   * The read is one indexed row through better-sqlite3, i.e. synchronous and
   * free, which is what lets `buildSpawn` stay pure.
   *
   * Contract, relied on by both callers: synchronous, `null` (never `''`) when
   * unset. It MAY throw (SQLite can fail) — every call site goes through
   * `_resolveApiKeySafely()`, which is what turns that into a readable reason
   * instead of a rejected promise inside the availability cache.
   */
  protected resolveApiKey(): string | null {
    const stored = this.storedApiKey();
    if (typeof stored === 'string') {
      const trimmed = stored.trim();
      if (trimmed.length > 0) return trimmed;
    }
    const raw = process.env[this.dialect.serverKeyEnv];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * `resolveApiKey()` behind a guard. It hits SQLite (Lot 6b) and `probe()` must
   * never throw — a DB error has to become a readable reason, not a rejected
   * promise inside the availability cache.
   */
  private _resolveApiKeySafely(): { key: string | null; error: string | null } {
    try {
      return { key: this.resolveApiKey(), error: null };
    } catch (err) {
      return { key: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------------------------------------------------------------------------
  // PHASE A — per-session config dir
  // ---------------------------------------------------------------------------

  /**
   * Creates `<runtimeRoot>/opencode/<sessionId>/` (0700) holding:
   *   - `config/`, `data/`, `cache/`, `state/` — this session's `XDG_*` roots.
   *     `data/` is where opencode puts `opencode.db` (SQLite + WAL), `auth.json`
   *     and its logs; giving each session its own keeps the blast radius and the
   *     cleanup to one directory (C1, C1b).
   *   - `SWARM_ROLE.md` — the durable preamble, referenced from `instructions[]`.
   *
   * Also allocates the control-plane port + password (C8) — done here rather
   * than in `buildSpawn` because `buildSpawn` must stay pure and repeatable, and
   * a freshly minted password on every call would not match the running process.
   *
   * Unlike claude, this needs NO hook token and NO main HTTP port: opencode has
   * no shell-hook mechanism, its notification channel is the `--port` SSE stream.
   * A session with a `runtimeRoot` therefore always gets a config dir.
   *
   * `cleanupPaths` is the session dir itself: one `rmSync` takes the four XDG
   * roots, the SQLite db and the preamble with it. NOT optional — unlike
   * claude's dir (symlinks + a trust seed, nothing that grows), this one holds a
   * database and a log directory that grow for as long as the agent lives.
   */
  prepareSessionConfig(req: SessionConfigRequest): SessionConfigResult {
    if (!req.runtimeRoot) {
      log.warn({
        event: `session.${this.id}_no_runtime_root`,
        sessionId: req.sessionId,
        detail: `no runtimeRoot configured — ${this.id} cannot be isolated per session`,
      });
      return { configDir: null, cleanupPaths: [] };
    }
    this._sweepDeadSessions();
    const sessionDir = path.join(req.runtimeRoot, this.dialect.sessionSubdir, req.sessionId);
    try {
      fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(sessionDir, 0o700);
      } catch {
        /* best-effort — an existing dir with a different mode is not fatal */
      }
      const xdg: OpencodeXdgDirs = {
        config: path.join(sessionDir, 'config'),
        data: path.join(sessionDir, 'data'),
        cache: path.join(sessionDir, 'cache'),
        state: path.join(sessionDir, 'state'),
      };
      for (const dir of [xdg.config, xdg.data, xdg.cache, xdg.state]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          /* best-effort */
        }
      }
      let rolePath: string | null = null;
      if (req.preamble && req.preamble.length > 0) {
        rolePath = path.join(sessionDir, OPENCODE_ROLE_FILE);
        // `writeSessionFile`: a link left at this path by an earlier run would
        // otherwise be followed and this session's preamble written through it.
        writeSessionFile(rolePath, req.preamble);
      }
      const control = this._allocateControlPlane();
      this._sessions.set(sessionDir, {
        sessionId: req.sessionId,
        configDir: sessionDir,
        xdg,
        rolePath,
        control,
        mcpUrl: null,
      });
      log.info({
        event: `session.${this.id}_config_prepared`,
        sessionId: req.sessionId,
        configDir: sessionDir,
        controlPort: control.port,
        preamble: rolePath !== null,
      });
      return { configDir: sessionDir, cleanupPaths: [sessionDir] };
    } catch (err) {
      log.warn({
        event: `session.${this.id}_config_failed`,
        sessionId: req.sessionId,
        configDir: sessionDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return { configDir: null, cleanupPaths: [] };
    }
  }

  // ---------------------------------------------------------------------------
  // PHASE B.1 — team-comms MCP
  // ---------------------------------------------------------------------------

  /**
   * Records the team-comms url for the inline config and writes NO FILE, hence
   * the `null` return — the type's own definition of it ("null when this
   * provider needs no separate MCP artifact").
   *
   * That is the whole point of `OPENCODE_CONFIG_CONTENT`: the per-session secret
   * lives only in the process environment, and there is no path that could be
   * mistyped into the silent no-MCP-no-role session C1 warned about.
   *
   * Cost of returning null: `Session` writes no `[swarm-os] mcp.json written at
   * …` line into the session log, so the structured event below is the only
   * trace. It carries the port and the server key but NOT the url — the url
   * embeds the session secret.
   */
  writeMcpConfig(req: McpWriteRequest): McpWriteResult | null {
    if (!req.configDir) return null;
    const state = this._sessions.get(req.configDir);
    if (!state) return null;
    state.mcpUrl = `http://${req.mcpHost}:${req.mcpPort}/mcp/${req.orchestratorId}/${req.sessionSecret}`;
    log.info({
      event: `session.${this.id}_mcp_inline`,
      sessionId: req.sessionId,
      mcpServerKey: OPENCODE_MCP_SERVER_KEY,
      mcpPort: req.mcpPort,
    });
    return null;
  }

  /**
   * Nothing to unlink (the config never touched the disk) — this is where the
   * per-session state entry is dropped.
   *
   * It IS reliably called as of Lot 9a: `Session._cleanupMcpConfig` used to
   * early-return on `if (!this.mcpConfigPath) return;`, and `mcpConfigPath` is
   * ALWAYS null for a provider whose `writeMcpConfig` returns null — i.e. for
   * every inline-config provider, of which this is the first. The guard was
   * hoisted, so this now runs on every exit path (normal exit, failed spawn, and
   * `stop()` on a session with no process). `_sweepDeadSessions()` stays as the
   * belt to this braces: it is what bounds the map if a process is reaped in a
   * way that never reaches `_handleExit` at all.
   */
  removeMcpConfig(req: McpCleanupRequest): void {
    if (!req.configDir) return;
    this._sessions.delete(req.configDir);
  }

  /**
   * Drop state for every session whose config dir no longer exists on disk.
   *
   * `Session._cleanupSessionConfig` DOES always run on exit (it is not behind
   * the `mcpConfigPath` guard) and `rmSync`s our `cleanupPaths`, so a vanished
   * directory is hard evidence that the session is over. Run once per new
   * session — a `statSync` per live entry, which is nothing next to the four
   * `mkdirSync`s that follow — so the map's size tracks live sessions instead of
   * growing for the lifetime of a 24/7 process.
   */
  private _sweepDeadSessions(): void {
    for (const [dir, state] of this._sessions) {
      if (!fs.existsSync(dir)) {
        this._sessions.delete(dir);
        log.info({
          event: `session.${this.id}_state_swept`,
          sessionId: state.sessionId,
          configDir: dir,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PHASE B.2 — argv + env
  // ---------------------------------------------------------------------------

  /**
   * Pure: argv + env, no I/O. Everything it needs on disk was created in phase A
   * and every path it emits goes through `req.paths.data(…)`.
   *
   * argv (report §"Contrat pour l'adaptateur"):
   *   `--auto --port <p> --hostname 127.0.0.1 --model openrouter/<v>/<m>
   *    --prompt <text>`
   *
   * The working directory is set through the PTY, never argv: the positional of
   * `opencode [project]` is the PROJECT PATH (C0), so a prompt passed
   * positionally would become a directory name. `Session` maps the cwd with
   * `paths.workspace` on its side; NOTHING in this adapter belongs under the
   * workspace root, so `paths.workspace` is correctly never called here.
   *
   * Throws rather than degrading, in two cases — `Session._spawn` catches it,
   * marks the session `failed` and writes the message into the session log:
   *   - no config dir  ⇒ no XDG isolation, no MCP, no role. An opencode started
   *     like that would inherit the operator's own `~/.config/opencode`, share
   *     one `opencode.db` with every other session, and look perfectly healthy.
   *   - no API key     ⇒ opencode has no `openrouter` provider at all (C5), so
   *     the TUI boots and every turn fails on an unresolvable model id.
   */
  buildSpawn(req: SpawnRequest): PreparedSpawn {
    if (!req.configDir) throw new Error(this.dialect.text.noConfigDir);
    const state = this._sessions.get(req.configDir);
    if (!state) {
      throw new Error(
        `${this.id} has no prepared session state for ${req.configDir} — ` +
          'prepareSessionConfig must run before buildSpawn',
      );
    }
    const resolved = this._resolveApiKeySafely();
    if (!resolved.key) {
      const { noApiKey } = this.dialect.text;
      throw new Error(resolved.error ? `${noApiKey} (${resolved.error})` : noApiKey);
    }

    const model = this.cliModelId(req.model);
    const config = this.buildConfig({
      model,
      // The AGENT resolves this path, but it is a file WE wrote inside our own
      // data root — hence `paths.data`, not `paths.workspace`.
      instructionsPath: state.rolePath ? req.paths.data(state.rolePath) : null,
      mcpUrl: state.mcpUrl,
    });

    const args: string[] = [
      // C4 — without this (or `permission:"allow"`, and we set both) the loop
      // stops on an `Allow once / Allow always / Reject` dialog that emits no
      // bytes: an agent frozen forever, looking idle.
      '--auto',
      // C8 — per-session HTTP control plane + `GET /event` SSE stream. Binding
      // it is what makes `notificationHook: true` reachable at all.
      '--port',
      String(state.control.port),
      '--hostname',
      state.control.hostname,
      '--model',
      model,
    ];
    // `--prompt <text>` auto-submits the first turn AND leaves the interactive
    // session alive (C6c) — the exact equivalent of claude's positional prompt.
    // The resume notice rides it (one-shot context that a later `/clear` should
    // discard), while the durable role went to `instructions[]`.
    const prompt =
      req.resumeNotice && req.initialPrompt
        ? `${req.resumeNotice}\n\n${req.initialPrompt}`
        : (req.resumeNotice ?? req.initialPrompt ?? null);
    if (prompt) {
      args.push('--prompt', prompt);
    }

    // ⚠️ EVERYTHING GOES THROUGH `secretEnv`, and `env` is left EMPTY on purpose.
    //
    // `PreparedSpawn.env` lands on the REMOTE COMMAND LINE under SSH
    // (`agent-process.ts` emits `env K=V … exec …`), which every user on the host
    // can read through `ps`. Three of the values below are secrets:
    //
    //   - `OPENROUTER_API_KEY`       a billable credential;
    //   - `OPENCODE_CONFIG_CONTENT`  embeds the per-session team-comms MCP url,
    //                                whose PATH *is* the session's credential
    //                                (`mcp/server.ts` authenticates on
    //                                `(orch_id, session_secret)` alone — leaking
    //                                it hands over the agent's mailbox);
    //   - `OPENCODE_SERVER_PASSWORD` guards an API that can drive the agent and
    //                                read its whole transcript (C8).
    //
    // The remaining four (`XDG_*`, `OPENCODE_DISABLE_AUTOUPDATE`, `TERM`) are not
    // sensitive, but splitting the env two ways to save four `ps`-visible tokens
    // would buy nothing and leave a seam where a future value lands on the wrong
    // side. `Session` applies both buckets to the same process — the only
    // difference is exposure — so routing the whole env is free.
    //
    // Under SSH `Session` writes these to a 0600 file in the per-session config
    // dir and has the remote shell source it; in local transport they are merged
    // straight into the child's environment (no command line to leak through).
    const { envPrefix } = this.dialect;
    const secretEnv: Record<string, string> = {
      // C1 — inline config beats `OPENCODE_CONFIG=<file>`: no path to typo (a
      // missing one is IGNORED, not fatal) and the MCP secret never hits disk
      // as a config file. It now transits a 0600 env file under SSH, which is
      // strictly better than the command line it used to ride.
      [`${envPrefix}_CONFIG_CONTENT`]: JSON.stringify(config),
      XDG_CONFIG_HOME: req.paths.data(state.xdg.config),
      XDG_DATA_HOME: req.paths.data(state.xdg.data),
      XDG_CACHE_HOME: req.paths.data(state.xdg.cache),
      XDG_STATE_HOME: req.paths.data(state.xdg.state),
      // Never let an agent rewrite its own binary mid-session.
      [`${envPrefix}_DISABLE_AUTOUPDATE`]: '1',
      // C8 — the control plane is UNAUTHENTICATED without these, and it can
      // drive the agent and read its transcript. Not optional on a shared host.
      [`${envPrefix}_SERVER_USERNAME`]: state.control.username,
      [`${envPrefix}_SERVER_PASSWORD`]: state.control.password,
      // C5 — without it opencode has no `openrouter` provider at all and every
      // model id fails to resolve. Read fresh on every spawn from
      // `instance_settings` (Lot 6b), so a rotation from the UI reaches the next
      // agent without touching the container.
      [this.dialect.apiKeyEnv]: resolved.key,
      // node-pty already names the pty `xterm-256color`; set it explicitly so a
      // remote login shell that scrubs the environment cannot leave the TUI
      // rendering into a dumb terminal.
      TERM: 'xterm-256color',
      ...this.dialect.extraEnv,
    };
    return { command: this.binary, args, env: {}, secretEnv };
  }

  // ---------------------------------------------------------------------------
  // Control plane (consumed by Lot 6c)
  // ---------------------------------------------------------------------------

  /**
   * Port / credentials of a live session's TUI control plane, or `null` once the
   * session is gone. Keyed by the config dir `prepareSessionConfig` returned
   * (`Session.claudeConfigDir`).
   *
   * ┌─────────────────────────────────────────────────────────────────────────┐
   * │ LOT 6c — THE `/event` CONSUMER IS MISSING, and it is what makes         │
   * │ `notificationHook: true` true in practice. It must:                    │
   * │  • `GET <baseUrl>/event` with basic auth (username/password below) and  │
   * │    keep the SSE stream open for the session's lifetime;                │
   * │  • on `permission.asked`  → the agent is BLOCKED on a human. Alarm.    │
   * │  • on `session.idle`      → the turn is finished. THIS, not the byte    │
   * │    rate, is the idle signal: C4 proved a frozen TUI is silent too.     │
   * │  • treat a dead/unreachable plane as "no notification channel for this │
   * │    session" and fall back to `_idleSince`, never as a spawn failure.   │
   * │                                                                         │
   * │ ⚠️ UNDER SSH THE PLANE IS ON THE HOST'S LOOPBACK. `SshAgentProcess`     │
   * │ only sets up a REVERSE forward (`-R`, for MCP). Reaching this port from │
   * │ the container needs a FORWARD one (`ssh -L <port>:127.0.0.1:<port>`) —  │
   * │ an additive change to `agent-process.ts`, out of scope for Lot 6a.     │
   * │                                                                         │
   * │ Bonus available on the same plane: `POST /tui/append-prompt` +          │
   * │ `/tui/submit-prompt` (both answered 200 and really drove the session in │
   * │ C8) replace blind keystroke writes with an acknowledged injection path, │
   * │ and `GET /mcp` / `opencode mcp list` is a model-free health check for   │
   * │ the team-comms wiring.                                                  │
   * └─────────────────────────────────────────────────────────────────────────┘
   */
  controlPlane(configDir: string | null): OpencodeControlPlane | null {
    if (!configDir) return null;
    return this._sessions.get(configDir)?.control ?? null;
  }

  /**
   * Allocate a control-plane port + basic-auth password.
   *
   * Ports are handed out by a rotating cursor over a 900-port window rather than
   * by hashing the session id: with a few dozen live sessions a hash collides
   * often enough to matter (birthday paradox), a cursor cannot collide among
   * concurrently live sessions at all.
   *
   * Known limits, both accepted for Lot 6a and both loud rather than silent:
   *   - `--port 0` (let opencode pick) is NOT usable: we would never learn which
   *     port it chose, and the whole value of the flag is that WE can connect.
   *   - two swarm-os servers driving the same host over SSH share the host's
   *     port space and could clash. If a port is taken, opencode fails to bind
   *     at boot — a visible failed session, not a silent degradation.
   * `protected` so a subclass (tests, a future lot) can pin the allocation.
   */
  protected allocateControlPort(): number {
    const slot = this._portCursor % OPENCODE_CONTROL_PORT_COUNT;
    this._portCursor = (this._portCursor + 1) % OPENCODE_CONTROL_PORT_COUNT;
    return this.dialect.controlPortBase + slot;
  }

  /** 32 hex chars from the CSPRNG. `protected` so tests can pin it. */
  protected generateServerPassword(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  private _allocateControlPlane(): OpencodeControlPlane {
    const port = this.allocateControlPort();
    return {
      port,
      hostname: CONTROL_HOSTNAME,
      username: CONTROL_USERNAME,
      password: this.generateServerPassword(),
      baseUrl: `http://${CONTROL_HOSTNAME}:${port}`,
    };
  }

  // ---------------------------------------------------------------------------
  // Context reset
  // ---------------------------------------------------------------------------

  /**
   * `/clear` (new context, role preserved — proven in a live PTY in C3) and
   * `/compact` (summarise) are opencode's own slash commands, so the mapping is
   * the identity.
   *
   * The `instructions` argument is DROPPED on purpose. C3 injected the bare
   * `/clear`; whether opencode's slash commands accept a free-text argument is
   * UNVERIFIED, and its command palette matches on the typed token — a
   * `/compact <text>` that fails to match would leave the palette open with a
   * half-typed line and the compaction would never run, which is exactly the
   * silent failure the report warns about. A generic compaction is a lesser
   * loss than no compaction, so we log the drop and send the bare command.
   */
  contextResetLine(cmd: ContextResetCommand, instructions?: string): string | null {
    if (instructions && instructions.length > 0) {
      log.info({
        event: `session.${this.id}_reset_instructions_dropped`,
        cmd,
        detail:
          `${this.id} slash commands are not verified to accept a free-text argument; ` +
          'sending the bare command',
      });
    }
    return cmd;
  }

  /**
   * `team_team_whoami` — delegated to `opencodeMcpToolName`, which stays the
   * single source of truth for the mangling (module header, point 4). The
   * default server key it closes over is the one `buildOpencodeConfig` writes,
   * so a change to `OPENCODE_MCP_SERVER_KEY` moves the config and the preamble
   * together instead of silently desynchronising them.
   */
  mcpToolName(logicalName: string): string {
    return opencodeMcpToolName(logicalName);
  }

  // ---------------------------------------------------------------------------
  // Runtime materialisation — nothing to do
  // ---------------------------------------------------------------------------

  /** No container-side shared state: there is no host credential to lift (C5). */
  initRuntime(_opts: RuntimeInitOptions): RuntimeInitOutcome {
    return { initialized: false, copied: false, skipReason: 'not-applicable' };
  }

  refreshSharedFiles(_opts: RuntimeInitOptions): void {
    /* nothing shared container-side */
  }

  // ---------------------------------------------------------------------------
  // Availability
  // ---------------------------------------------------------------------------

  /**
   * Two independent prerequisites, and the operator is told WHICH one is
   * missing — an installed opencode without a key is installed-but-useless, and
   * "provider unavailable" with no distinction would send them looking in the
   * wrong place.
   *
   * Binary first, deliberately: it is the bigger prerequisite (`opencode` is the
   * only one of the four CLIs not installed on this host), and reporting the key
   * first would have an operator configure a key for a CLI that still is not
   * there. `available:false` with a version attached is the "installed, no
   * credentials" state.
   *
   * Never throws: `probeCliBinary` already converts every failure into a reason,
   * and the key lookup goes through `_resolveApiKeySafely` because Lot 6b's
   * implementation will read SQLite.
   */
  async probe(ctx: ProviderProbeContext): Promise<ProviderAvailability> {
    const cli = await probeCliBinary({ ...ctx, binary: this.binary });
    if (!cli.available) {
      return {
        available: false,
        reason:
          cli.reason ??
          `\`${this.binary}\` is not usable — install it on the agent host (\`npm i -g ${this.dialect.npmPackage}\`)`,
      };
    }
    const resolved = this._resolveApiKeySafely();
    if (resolved.error) {
      return {
        available: false,
        reason: `${this.dialect.text.keyUnreadable}: ${resolved.error}`,
        ...(cli.version ? { version: cli.version } : {}),
      };
    }
    if (!resolved.key) {
      return {
        available: false,
        reason: this.dialect.text.noKeyConfigured,
        ...(cli.version ? { version: cli.version } : {}),
      };
    }
    return cli;
  }
}
