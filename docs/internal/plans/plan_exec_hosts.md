# Plan — Execution hosts (run agents on other machines over SSH)

Status: **draft v2, not implemented**. Written against `chore/open-source-readiness`
(2026-12) and revised after a fact-check and a design review (§10). Paths and
line numbers are hints; the code is the source of truth.

## 1. Goal

Let one swarm-os instance run some of its agents on **other machines** reached
over SSH, chosen **per team, per role or per agent**, while the rest keep
running where they run today.

Motivation: the server hosting swarm-os runs out of CPU/RAM. The swarm-os
server process itself is cheap; the cost is the agent CLIs (`claude`, `codex`,
…) and what they launch (builds, tests, docker). Moving those processes to a
bigger machine fixes it without splitting the instance in two (one UI, one
task board, one team-comms bus, one cost ledger).

Simpler alternatives considered and why they are not enough:

- *Move the whole instance to a bigger machine* — fine if one machine is
  enough; it does not add capacity, and it is all or nothing.
- *Point the existing `ssh` transport at the other machine* — works only if the
  other machine mounts the server's `dataDir` and all agents move together (the
  transport is global). Useful as a stop-gap, not as the design.
- *Run a second instance* — no shared board, bus or view across teams.

Non-goals (v1): automatic placement, live migration of a running agent, a
workspace sync engine (git/rsync), opencode on a remote host (its control plane
is already unreachable under the `ssh` transport: no source at
`session.ts:1203`, no `-L` forward at `opencode.ts:868`), plugin `host-exec`
jobs on an agent's own host.

## 2. What exists today

The `ssh` agent transport (`SWARM_OS_AGENT_TRANSPORT=ssh`, `config.ts:1035`)
launches agents with `ssh -tt <target> bash -lc '… exec claude …'`
(`SshAgentProcess`, `orchestrator/agent-process.ts`). It was built for **one**
case: the swarm-os container talking to **its own host**, which bind-mounts
`dataDir` and `workspaceRoot`. Assumptions that break for another machine:

| Assumption | Where |
|---|---|
| One global transport + `sshTarget`, read at ~40 sites (`config.agentTransport === 'ssh'`) | `Config`, e.g. `orchestrator/index.ts:580` |
| Per-session files written by the server are visible to the agent through the `dataDir` bind mount. Two separate trees: `<claudeRuntimeDir>/sessions/<id>` (`claude.ts:384`) and `<mcpRuntimeDir>/orch-X/session-Y/mcp.json` (`mcp-config.ts:55`); plus the secret env file (`session.ts:2993`) and gemini's per-session home. Under `local`, `mcpRuntimeDir` is `/tmp/swarm-os`, outside `dataDir` (`config.ts:1112`). | `path-translate.ts`, `SessionSshTransport` (`session.ts:65`) |
| The claude trust/onboarding seed is read from the host's `.claude.json` through a read-only mount (`siblingSource`) | `claude.ts:437-447` |
| Host-side state dirs are global and **frozen into the provider adapters** at construction | `codex.ts:328`, `gemini.ts:511`, `opencode.ts:452`; only claude's `hostSharedDir` travels per session (`session.ts:988`) |
| Only the MCP port is reverse-tunnelled, same number both sides; the hook `curl` targets the global `config.hookUrl` | `agent-process.ts:190`, `config.ts:807`, `index.ts:724,881,1077`, `codex.ts:489` |
| The mux master is whichever ssh connected first (`ControlMaster=auto`), socket keyed by `sshTarget` only, forward failures ignored (`ExitOnForwardFailure=no`) | `agent-process.ts:180-191`, `ssh-exec.ts:88-95` |
| Transcript / range / context readers are chosen **per orchestrator** from the global transport, and `hostExec` throws unless the global transport is `ssh` | `index.ts:536-546`, `ssh-exec.ts:232` |
| Probes, availability, codex catalogue keyed by the global transport | `probe.ts:53`, `availability.ts:110`, `gemini.ts:1168`, `catalogue.ts:814,1064` |
| Skill / plugin asset paths translated with the global `hostWorkspaceRoot` | `skills/assets.ts:41`, `plugins/agent-assets.ts:45` |
| An incomplete SSH config **silently falls back to a local session** | `index.ts:580-587` (`_sshTransportBundle` returns `null`) |
| One instance-wide hook token; hooks accept any `orch_id`/`session_id`; `transcript_path` is adopted unchecked | `config.ts:697`, `http/routes/hooks.ts`, `session.ts:1247` |
| An agent is killed by signalling the local `ssh` PTY; there is no remote kill for agents (the remote kill in `ssh-exec.ts:336-411` is for plugin host jobs only) | `agent-process.ts:268-283` |

What is reusable:

- `Session` already takes a per-session `SessionSshTransport` bundle and builds
  a per-session path mapper (`session.ts:1041-1054`); all per-session writes
  happen **at session construction / spawn** — there are no post-spawn writers
  (`prepareSessionConfig` `session.ts:975`, `writeMcpConfig` `:2680`,
  `_writeSecretEnvFile` `:2746`; resume builds a new `Session`).
- Provider resolution already follows `session > team > role > instance`;
  host resolution mirrors it.

## 3. Core idea

An **execution host** (`ExecHost`) becomes a first-class object, and every
per-session decision that reads the global SSH config reads **the session's
host** instead.

```
ExecHost
  id           'builtin' | user-defined slug
  kind         'local' | 'ssh'
  ssh          { target, port, keyPath }               kind=ssh
  mount        server-side path where this host's export is mounted   (§4.2)
  hostRoot     the same directory, as seen on the host
  dirs         { claude, codex, gemini }               host-side ~/.X
  geminiAuthType
  remotePorts  { mcp, hook } remote side of the forwards (§4.4)
  maxAgents
  enabled
```

- The current env configuration is synthesised into **one built-in host**
  (`builtin`, kind `local` or `ssh`). Existing deployments see no change.
- Extra hosts are declared in a **file** (§4.1), always `kind: 'ssh'`.
- Resolution: `session.exec_host` > `orchestrators.default_exec_host` >
  `roles.default_exec_host` > `builtin`. The resolved id is **persisted on the
  session**; auto-resume uses it. An unknown, disabled or misconfigured host is
  an **error**, never a silent fallback to local.

## 4. Design

### 4.1 Host definitions: a file, not a table

`<dataDir>/exec-hosts.json`, read lazily (re-read when its mtime changes, no
watcher), validated with zod; an invalid file keeps the last good version and
surfaces the error in the UI.

Why not a DB table + CRUD API: adding a host already needs a key file and a
mount inside the container — an operator action on the server, not a UI
action. A file avoids the CRUD routes, the admin gating, and the risk of an API
field (`key_path`) becoming an arbitrary-file reader. The UI lists hosts
read-only.

`known_hosts`: one file per host under `<dataDir>/ssh/known_hosts.<id>`
(`accept-new`, persisted across container recreates; fingerprint shown in the
UI). Today it is a single `/tmp/swarm-os-known-hosts`.

### 4.2 Files: one export per host, owned by the host

**The heavy side owns the disk.** Each remote host exports **one directory**
(NFS over Tailscale/WireGuard, restricted to the server's address; or sshfs)
that the server mounts at `host.mount`. It holds:

```
<hostRoot>/workspace/          the teams' trees placed on this host
<hostRoot>/runtime/            per-session dirs for sessions on this host:
    claude/sessions/<id>/      (CLAUDE_CONFIG_DIR)
    mcp/orch-X/session-Y/      (mcp.json)
    env/                       (secret env files, 0600)
    gemini/<id>/               (gemini per-session home)
    seed/claude.json           (trust seed fetched from the host, §4.3)
```

The server writes per-session files for a session on host H **under
`H.mount/runtime`** instead of the global runtime dirs, and the session's path
mapper maps `H.mount → H.hostRoot`. That is exactly today's `shared` code path
(write locally, the agent sees it through a mount), so:

- no staging / push step, no remote cleanup protocol: the existing local
  cleanup (gemini home deletion, `gemini.ts:599`) works as is;
- the SQLite DB never leaves the server (`dataDir` itself is not shared);
- the `local`-built-in case (`mcpRuntimeDir` in `/tmp`) stops mattering, since
  remote sessions never use the global runtime dirs.

Refactor implied: the runtime roots (`claudeRuntimeDir/sessions`,
`mcpRuntimeDir`, env dir, gemini homes) are passed **per session** from its
host, not read from `Config`.

Workspace: a team placed on H has its `cwd` under `H.mount/workspace`. All
sessions of a team must see the same tree: a session whose `cwd` is not under a
path its host maps is **refused at spawn**. Mixed teams (lead on the built-in
host, workers on H) work only if the built-in host's **agents** see
`H.mount`; the reverse (a worker on H using a built-in tree) is refused.

Trap with a `builtin` of kind `ssh`: its agents run in the **host OS's** mount
namespace, cwd rewritten by prefix to `hostWorkspaceRoot`
(`session.ts:1046-1051`). If H's export is mounted only inside the container
(or bound without propagation), the host sees an empty directory, `cd`
succeeds (`agent-process.ts:142`) and the agent silently works in an empty
tree. Rule: under `ssh`, H's export is mounted **on the host OS** under
`hostWorkspaceRoot` and bound into the container with `rslave` propagation.
The workspace marker check (§4.6) runs **from the agent's real host** (over ssh
for a `builtin` of kind `ssh`), and a session on a tree whose mount is down
fails fast as `workspace-unavailable`.

Mount robustness (blocker if ignored): the server uses sync `fs` calls on the
workspace (`codegraph/scan.ts`, `skills/assets.ts`, `plugins/agent-assets.ts`).
A **hard** NFS mount on a vanished host would freeze the Node event loop — the
whole instance, local teams included. The deploy guide mandates `soft,timeo=,
retrans=` (or sshfs with `ServerAliveInterval` + `reconnect`), and lot 1 audits
sync `fs` calls on host mounts. Codegraph full-tree scans over the mount are
measured in lot 0; if too slow, codegraph is disabled for teams on remote hosts.

### 4.3 Claude trust seed

The seed `.claude.json` must come from **H's** `~/.claude.json` (userID,
onboarding), not the built-in host's (`claude.ts:440-446`). The host check
(§4.6) copies it over SSH into `H.mount/runtime/seed/claude.json`; the claude
adapter reads the seed from the session's host. Verified in lot 0 that a fresh
session on H does not stop on a trust or login dialog.

### 4.4 Tunnel and hooks

- **Two reverse forwards per host**, both on the explicit master (below):
  `-R 127.0.0.1:<host.remotePorts.mcp>:127.0.0.1:<mcpPort>` and
  `-R 127.0.0.1:<host.remotePorts.hook>:127.0.0.1:<hookPort>`.
- **A new hook-only loopback listener** (`hookPort`, bound to `127.0.0.1` like
  MCP, same invariant) serves only `POST /hooks/notification` with a hard body
  cap (~256 KB, 413 above) and an opaque 404 for everything else. The hook
  logic is extracted from the Express route (`http/routes/hooks.ts:432-443`)
  into a pure `handleHook(body, bearer)` shared by both entry points; the
  main-port route stays for the local transport. Not merged into the MCP
  listener: that one is a raw regex router with no body cap
  (`mcp/server.ts:31,186-190`) and a different auth model (per-session secret
  in the URL vs bearer) — one auth model per listener. The main API port is
  never forwarded, so H's loopback never exposes the API.
- `mcp.json` URL and hook URL (claude settings, codex notify script) are built
  per session from its host (`hookUrlFor(host)`, `mcpUrlFor(host)`).
- Remote ports default to values derived from the instance name, overridable;
  a collision fails loudly (below) as `tunnel-down: port in use`.

**Explicit mux master per host**, owned by the host registry:
`ssh -MNf -o ExitOnForwardFailure=yes -o ControlPath=<…-<hostId>.sock> -R …`
started on first use and supervised (re-created on exit). Sessions, readers and
probes connect with `ControlMaster=no` on that path; the socket is keyed by
**host id** (today by `sshTarget`, so two hosts with the same target but a
different key would share a master).

### 4.5 Hook security

A remote host is "full code execution as that account"; it must not be able to
act on sessions elsewhere or make the server read local files.

- **Per-host hook token** written into that host's sessions; the hook route
  accepts an event only if the session belongs to the token's host.
- `transcript_path` is accepted only under that session's expected directory
  (`session.ts:1247`), on every host — closes the "tail `/dev/zero`" case.
- **`team.spawn_worker`** (`mcp/tools.ts:548`) gains `exec_host`, but a lead may
  spawn only on **its own host** or hosts allow-listed for its team — never
  from a remote host onto the built-in host by default.
- The secret env file lands on H's disk (0600, dedicated account) and is
  deleted on session removal; documented.

### 4.6 Per-host services

**Per session's host** (refactor in lot 1):
`SshAgentProcess` options; path mapper; runtime roots (§4.2); readers
(tail / range / context, codex rollout lister `session.ts:1195`) — chosen **per
session**, not per orchestrator; `hostExec` takes a host instead of asserting the
global transport; provider adapter host dirs and gemini auth type passed in the
`SessionConfigRequest` instead of frozen at adapter construction; probes,
availability and codex catalogue keyed by host id; skill/plugin asset path
translation.

**Instance-level, stays on the built-in host**: update runner, boot
`initRuntime` (`index.ts:149`), `improve-via-ssh`, plugin `host-exec` jobs.

**Health check** — lazy (on spawn, TTL ~60 s, and on demand), one SSH
round-trip: reachable, provider binaries resolve under `bash -lc` (+ version),
`hostRoot/runtime` writable **and visible through `host.mount`** (marker file
written by the server, read by the host — proves both see the same tree),
tunnel answers, trust seed refreshed. Result `ok | degraded | down` with reason.
A spawn on a `down` host fails fast; `maxAgents` caps live sessions per host.

### 4.7 Failure modes

- **Master / network loss**: every agent on H loses its ssh at once (exit 255).
  Classify as `transport-lost`, not an agent crash; auto-resume with backoff
  once the host check passes again.
- **Orphans**: after a network loss the remote CLI and its tool subprocesses
  keep running — sshd only notices through `ClientAliveInterval` (off by
  default, and setting it needs root, which the dedicated-account rule
  excludes; kept as optional hardening in the docs) or TCP keepalive (~2 h).
  Resuming without a kill would start a second agent on the same cwd and
  transcript. Under `ssh -tt` the login shell leads a new session and `exec`
  (`agent-process.ts:142`) keeps its pid, so `$$` is pid = pgid = sid. The
  remote command records `$$` **and its start time** (field 22 of
  `/proc/$$/stat`) in `runtime/…/<session>/pid`; before resuming, the server
  kills the whole **session** (`pkill -TERM -s <sid>`, then `KILL` after a
  grace) — tool subprocesses may have their own process groups but stay in the
  session — and only if the recorded start time still matches (pid reuse after
  a host reboot). Long-term option: `tmux`/`dtach` on the host (§9).
- **Host down at boot**: its sessions are marked `interrupted` with the reason;
  never moved elsewhere.

## 5. Data model

Hosts live in the file (§4.1). DB changes are column additions only
(`applyMigrations`, idempotent):

```sql
ALTER TABLE sessions      ADD COLUMN exec_host TEXT;  -- NULL = builtin (pre-existing rows)
ALTER TABLE orchestrators ADD COLUMN default_exec_host TEXT;
ALTER TABLE roles         ADD COLUMN default_exec_host TEXT;
```

## 6. API and UI

- `GET /api/exec-hosts` (read-only list + health), `POST /api/exec-hosts/:id/check`.
- `exec_host` accepted wherever `provider` is: team creation, add-worker, role
  create/edit, crons, `team.spawn_worker` (with the §4.5 rule).
- UI: host selector next to the provider selector (provider availability shown
  for the selected host); host badge on agent cards; a read-only Hosts panel
  (health, fingerprint, live agents / cap).

## 7. Lots

Vertical slices; each ships green (`pnpm -r typecheck`, unit, integration — one
suite at a time, fixed ports).

**Lot 0 — Spike on the first real host (no product code).**
The first host is a second server reachable over SSH via Tailscale. By hand:
NFS export (soft) of one directory mounted on the server; explicit master with
`ExitOnForwardFailure=yes` and a non-default remote port; a claude session
whose config dir and `mcp.json` are under the mount; trust seed fetched from
the host; MCP tools and a hook (prototype hook-only listener)
reach the server through the two forwards; transcript read; kill; simulated Tailscale blip (master
death, orphan, resume). Measure workspace latency from the server (IDE,
`git status`, a codegraph scan). Deliverable: findings appended here,
amending §4 where needed.

**Lot 1 — `ExecHost` abstraction, no behaviour change.**
Registry holding only `builtin`; per-session host carried through
`Session`; runtime roots, readers, `hostExec`, provider host dirs, hook/MCP URLs,
asset translation all read from the session's host; explicit error instead of
the silent local fallback. Audit of sync `fs` calls on workspace paths. Tests
freeze that `builtin` local and ssh produce **byte-identical** spawn argv,
settings and `mcp.json` to today.

**Lot 2 — First remote host, end to end.**
`exec-hosts.json` loader; `exec_host` columns + resolution + persistence +
resume; per-host runtime dirs under the mount; explicit master + supervised
tunnel; hook-only loopback listener; per-host hook token + `transcript_path`
check; trust seed; per-host known_hosts; pid file + remote kill before resume;
`transport-lost` classification. Selection via API only. **After this lot a
team can run on the remote host.**

**Lot 3 — Providers and health on hosts.**
Probes / availability / codex catalogue / gemini auth per host; health check;
`maxAgents`; fail-fast spawn; boot behaviour on a down host;
`team.spawn_worker` host rule.

**Lot 4 — UI.**
Selectors, badges, Hosts panel.

**Lot 5 — Docs.**
`docs/deploy/` (en + fr): adding a host (dedicated account, key, CLI logins,
NFS export with soft options or sshfs, Tailscale note, `exec-hosts.json`),
the security paragraph, a troubleshooting table (tunnel-down, port in use,
binary not on PATH, workspace not mapped, mount stalled).

## 8. Risks and open questions

1. **Mount behaviour under failure** — soft NFS returns `EIO` instead of
   hanging; every server path touching a host mount must handle that (lot 1
   audit). sshfs vs NFS decided in lot 0.
2. **Workspace latency for server-side reads** (IDE, git views, codegraph).
   Fallback if too slow: disable codegraph for remote teams; proxying other
   reads through SSH is out of scope for v1.
3. **Hook listener** — a test must prove a hook bearer never reaches an MCP
   path and vice versa (two listeners, two auth models, §4.4).
4. **Same CLI account on a host shared by two instances** would race on OAuth
   refresh; documented as unsupported.
5. **Clock skew** between hosts: the server keeps stamping events itself.
6. Claude per-session dirs are never cleaned up today (`claude.ts:372`,
   `cleanupPaths: []`); on a remote host's disk this grows — add cleanup on
   session removal for remote hosts (lot 2).

## 9. Later

- Automatic placement (`exec_host: 'auto'`, least-loaded enabled host).
- Agents inside `tmux`/`dtach` on the host to survive network blips.
- Plugin `host-exec` jobs on an agent's own host.
- A sync-based workspace mode for hosts that cannot export a directory.
- opencode on remote hosts (needs a `-L` forward for its control plane).

## 10. Review log (v1 → v2)

- Fact-check: there are no post-spawn writers of per-session files; readers
  are per orchestrator, not per session; provider host dirs are frozen in the
  adapters; there is no remote kill for agents; the claude trust seed reads the
  built-in host's file; incomplete SSH config falls back silently to local;
  mux socket keyed by target only.
- Design review: v1's `staged` push mode replaced by a per-host export also
  carrying the runtime dirs (§4.2) — removes the push step, the remote cleanup
  protocol and the main correctness risk; DB table + CRUD replaced by a file;
  explicit supervised mux master with `ExitOnForwardFailure=yes`; hook
  hardening (per-host token, `transcript_path` bound, main API port never
  forwarded); `spawn_worker` escalation rule; `transport-lost` + orphan kill;
  soft mounts mandatory; lots reordered as vertical slices.
- Second round on my own arbitrations: hooks get a dedicated loopback listener
  rather than sharing the MCP one; orphan kill targets the whole session with a
  start-time guard; a `builtin` of kind `ssh` needs H's export mounted on the
  host OS with `rslave` propagation, checked from the agent's real host.
