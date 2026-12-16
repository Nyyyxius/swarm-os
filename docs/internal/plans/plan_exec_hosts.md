# Plan — Execution hosts (run agents on other machines over SSH)

Status: **implemented — Lots 0–5 done (§11–§14)**. Written against `chore/open-source-readiness`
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
sync `fs` calls on host mounts. Lot 0 measured it (§11): a vanished soft mount makes **every** sync call
block the event loop `timeo × (retrans+1)` ≈ 15 s before `EIO`, and server-side
reads of large trees are seconds-slow even when healthy. Hence:

- **Fail-fast guard**: every server-side access to a path under a host mount
  goes through one helper that first consults the host's cached health (§4.6,
  in memory, no I/O); a host not `ok` makes the call fail immediately with
  `host-unavailable` instead of touching the mount. The health check itself
  probes the mount over SSH, never through the mount.
- **Codegraph is disabled** for trees under a host mount in v1 (a sync
  fingerprint of a 15k-file tree took 4–5 s over NFS vs 120 ms locally).
- The export uses `sync` (safe) and the server mounts with
  `soft,timeo=50,retrans=2,vers=4.2,proto=tcp,noatime,actimeo=60,nconnect=4`.
- NFS hardening documented once (§11 item 1): NFSv4 only, listening on the
  Tailscale address only, `rpcbind`/`rpc-statd` masked, `all_squash` to the
  agent account, export restricted to the server's address.

### 4.3 Claude trust seed

The seed `.claude.json` must come from **H's** `~/.claude.json` (userID,
onboarding), not the built-in host's (`claude.ts:440-446`). The host check
(§4.6) copies it over SSH into `H.mount/runtime/seed/claude.json`; the claude
adapter reads the seed from the session's host and **always forces
`hasCompletedOnboarding: true`** (a fresh account's file lacks it and the
session stops on the theme/onboarding dialog — Lot 0).

The host check also `mkdir -p`s the shared `~/.claude` entries the session dir
symlinks to (`projects`, `session-env`, …): on a fresh account they do not
exist, the links dangle, the `SessionStart` hook fails and **no transcript is
written, silently** (Lot 0). Transcripts live in the host's home (via those
symlinks), not on the export: they are read over SSH (42 ms over the mux), and
the `transcript_path` bound (§4.5) is the host-side path under
`sessions/<id>/projects`.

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

**Explicit mux master per host**, owned by the host registry (validated in
Lot 0: a collision exits 255 with `remote port forwarding failed`; without
`ExitOnForwardFailure` the master exits 0 with no forward — today's silent bug):
`ssh -MNf -o ExitOnForwardFailure=yes -o ControlPath=<…-<hostId>.sock> -R …`
started on first use and supervised (re-created on exit). Sessions, readers and
probes connect with `ControlMaster=no` on that path; the socket is keyed by
**host id** (today by `sshTarget`, so two hosts with the same target but a
different key would share a master). Details from Lot 0:

- `ControlPath` must stay short (Unix socket limit ~104–108 bytes): e.g.
  `/run/swarm-os/<hostId>.sock` or `<dataDir>/s/<hostId>.sock`.
- Before starting a master: `ssh -O check`; if the socket is stale (master
  killed), unlink it — otherwise the new master prints "already exists,
  disabling multiplexing" and runs as a plain connection.
- After a network blip the host keeps the old forwards bound until sshd notices
  the dead connection, so re-creating the master **retries with backoff on
  "port in use"** — that is the normal state, not an error to surface at once.
- Never pass `-R` on mux clients: a client's forward lands on the master and
  outlives the client.
- `ServerAliveInterval=15`, `ServerAliveCountMax=3` on the master: the server
  notices a dead link in ~45 s.
- All hook `curl`s (Notification included) get `-m 5`: one hung inside a dead
  tunnel in Lot 0.
- Any local user on H can reach the forwarded loopback ports — one more reason
  for the per-host hook token (§4.5).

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
  transcript. Under `ssh -tt` + `exec` (`agent-process.ts:142`), `$$` is pid = pgid = sid
  (confirmed), but **claude's Bash tool runs each command in its own session**
  and detached children are reparented to pid 1, so a session kill misses them
  (Lot 0). What works: every descendant inherits `CLAUDE_CONFIG_DIR=<session
  dir>` (a unique value). The remote command records `$$` and its start time
  (field 22 of `/proc/$$/stat`) in `runtime/…/<session>/pid`; before resuming,
  the server runs one remote script as the agent account: `SIGTERM` the pid if
  its start time still matches, then after a grace `SIGKILL` every process of
  that user whose `/proc/<pid>/environ` contains that exact
  `CLAUDE_CONFIG_DIR` (non-claude providers get an equivalent per-session env
  marker, e.g. `SWARM_OS_SESSION_ID`). A clean local close already kills the
  remote CLI at once; this is for blips.
- **sshd `ClientAliveInterval 15` / `ClientAliveCountMax 3` under
  `Match User <agent account>` is part of the host setup** (not optional): with
  it, orphans and stale forwards were gone ~80 s after a blip even with the
  network still down; without it an idle dead connection lingers up to the TCP
  keepalive (2 h). It needs root once, like the NFS setup.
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

**Lot 0 — Spike on the first real host (no product code). Done — §11.**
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
`transport-lost` classification; mount fail-fast guard (§4.2); seed with
forced onboarding + shared-dir `mkdir -p` (§4.3); master hardening (short
socket, stale unlink, port-in-use backoff, `curl -m 5`); environ-marker kill
(§4.7); codegraph off on host mounts. Selection via API only. **After this lot a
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

## 11. Lot 0 findings (spike, 2026-12)

Done on the first real host (second server, SSH over Tailscale) with a
dedicated unprivileged agent account authenticated by a long-lived
`CLAUDE_CODE_OAUTH_TOKEN` in a 0600 env file sourced by its `~/.profile`. The
real `prepareSessionConfig`, `writeSessionMcpConfig`, `buildClaudeArgs` and
`buildRemoteCommand` were driven from a script; stand-in MCP and hook
listeners on the server's loopback.

1. **Export** — NFSv4.2 works; sshfs not needed. Host: `nfs-kernel-server`,
   `vers3=n`, listener bound to the Tailscale address, systemd drop-in ordering
   `nfs-server` after `tailscaled`, `rpcbind`/`rpc-statd` masked (they listened
   on 0.0.0.0 on a public, firewall-less machine). Export
   `rw,sync,no_subtree_check,all_squash,anonuid=<agent>,anongid=<agent>` to the
   server's address only. `all_squash` removes uid mapping issues (server
   writes land as the agent account) — any local user on the server who can
   reach the mount point acts as that account. Modes 0600/0700 preserved;
   symlinks stored verbatim (dangling one side, valid the other).
2. **Master** — `ssh -MNf -o ControlMaster=yes -o ExitOnForwardFailure=yes
   -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R … -R …` starts in
   0.28 s; sessions through `ControlMaster=no` in 0.067 s. Collisions fail
   loudly (exit 255). Mux clients can add forwards that land on the master and
   outlive them. Socket path length limit and stale-socket behaviour: §4.4.
3. **Session** — MCP `initialize`/`tools/list`/`tools/call` and both hooks
   reached the server through the forwards. Fresh account: onboarding dialog
   (fixed by forcing `hasCompletedOnboarding`) and dangling shared dirs
   (silently no transcript; fixed by `mkdir -p`): §4.3.
4. **Failure / kill** — pid = pgid = sid confirmed; session kill misses
   claude's tool subprocesses (own sessions); environ-marker kill works; start
   time guard works. Silent blip: local master/session die at ~45–52 s, remote
   claude + children survive; a hook `curl` without `-m` hung; stale forwards
   block master re-creation until sshd notices; with `ClientAlive` under
   `Match User`, cleaned in ~80 s: §4.4, §4.7.
5. **Latency** (local → over NFS, cold / warm):

   | Workload | Local | NFS |
   |---|---|---|
   | small repo (736 files) `git status` | ≤ 0.06 s | 0.96 s / 0.12 s |
   | 15.6k-file tree `find` | 0.06 s | 11.0 s / 3.1 s |
   | same tree `git status` | 0.24 s | 13.6 s / 1.2 s |
   | codegraph `sourceFingerprint` (sync) | 120 ms | 4.2–4.6 s |
   | `git clone` (small repo) | 0.29 s | 56 s (`sync` export) |

   With `actimeo=60,nconnect=4`: fingerprint 1.2–2.1 s, `git status` ~1.0 s.
   Export blocked: every sync `stat`/`read`/`write` → `EIO` after 15.0 s; two
   sync calls blocked the event loop 30.2 s: §4.2. Consequence for operators:
   clone and build **on the host**, not through the mount.

## 12. Lot 1–2 amendments (as implemented)

- **Lot 1** — `ExecHost`, `ExecHostRegistry`, `hookUrlFor`, `mcpEndpointFor`,
  `sessionRuntimeFor`, `pathMapperFor` in `modules/exec-hosts/`. The built-in
  host's output (argv, settings, `mcp.json`, session dirs) is frozen by
  `exec-hosts/builtin-freeze.test.ts`, verified against the pre-refactor code.
  Codex sessions live under `<dirname(claudeRuntimeDir)>/.codex-runtime`, and
  the claude setup also refreshes the shared runtime root on every spawn; the
  per-host layout covers both. §2's "silent local fallback" was only reachable
  from hand-built configs (`loadConfig` refuses it at boot); it now throws.
- **§4.4** — mux clients run with `ProxyCommand=false`: a missing master fails
  with exit 255 instead of opening a direct connection without forwards. The
  hook-only listener binds an **ephemeral** loopback port, lazily, when a
  remote host is first used (instances without remote hosts never open it).
  Masters are closed **after** the DB on shutdown (closing them first let dying
  sessions persist `killed`, which broke auto-resume). Spawning is synchronous,
  so routes, the MCP tool and resume `await` the master + prepare step first.
- **§4.5** — the per-host hook token is **derived** from the instance hook
  token and the host id (nothing new stored). The `transcript_path` bound
  applies on every host.
- **§4.7** — pid files live in `runtime/pids/<sessionId>` (they survive the
  deletion of provider session dirs); the environ marker is
  `SWARM_OS_SESSION_ID`. In-place resume after `transport-lost` gives up after
  30 min; a lead that gives up stops its team. `transport-lost` and `curl -m 5`
  apply to remote hosts only (adding them to builtin would change its frozen
  output).
- **§6** — routes are `/exec-hosts` (no `/api` prefix); restart and add-worker
  also make the host ready.
- Skill assets are staged per host and the activation notice is rendered per
  session with the path that agent sees; plugin assets are copied to usable
  remote hosts but the plugin API still announces the built-in path.
- E2E on the first host: team created in 0.98 s (master 0.58 s); MCP, both
  hooks, context usage OK; kill leaves no marked process; master `kill -9` →
  `transport-lost` in 8 ms, master back in 2.3 s, sessions resumed in ~3 s
  with no orphan; server restart → team auto-resumed on the host. Not tested:
  a silent network drop (needs root firewall changes).
- Carried to Lot 3: boot resume of sessions `interrupted` by a transport loss
  if the server restarts in that window; plugin `basePath` per host; one
  context-usage read fails on clean shutdown (master already gone); the
  shutdown race also exists, latent, in the built-in ssh transport.

## 13. Lot 2 review and Lot 3 amendments (as implemented)

- **Security (Lot 2 review, blocker)** — the server must never follow a
  symlink the host plants in its export. The export **must be mounted with
  `nosymfollow`**; the readiness check reads `/proc/self/mountinfo` (never
  blocks on a dead export) and marks the host `down` / `mount-unsafe` if the
  option is missing or nothing is mounted. Defence in depth: the export's
  top-level directories must be real directories; the trust seed is written
  and read back without following links. The server only creates and deletes
  links under the mount, never reads through one.
- **Agent crash vs link loss (Lot 2 review, major)** — ssh also exits 255 when
  the remote command dies from a signal with a healthy master. A 255 counts as
  `transport-lost` only if `ssh -O check` fails; otherwise it is an agent
  crash (`failed`, cleanup, orphan kill). The master's socket is never deleted
  without a failed `-O check` first.
- `ssh.target` may not start with `-` or contain whitespace/quotes; a host
  `mount` may not overlap `dataDir`, another host's mount, or contain
  `workspaceRoot` (a mount *under* `workspaceRoot` stays allowed, §4.2).
- **Health** — `ok | degraded | down`; `degraded` stays usable. One SSH round
  trip after the master answers (binaries + versions, two-way mount markers,
  both tunnels, gemini OAuth credentials, trust seed); server-side mount I/O
  is async, time-bounded, and only after SSH answered. TTL 60 s; a host found
  down less than 10 s ago fails a spawn at once (503 `HOST_UNAVAILABLE`).
- **Availability** per host; codex models from that host's CLI cache; gemini
  `oauth-personal` where the check found credentials; opencode reported
  unavailable on remote hosts. `GET /providers?execHost=<id>`.
- **`maxAgents`** caps new sessions per host across the instance (409
  `HOST_AT_CAPACITY`); resumes keep their slot.
- **Boot** — rows on a host not ready are marked `interrupted` /
  `host-unavailable` with the reason, never moved. `host-unavailable` and
  `transport-lost` sessions are boot-resumable; a resume that gave up becomes
  `*-abandoned` and is not. A lead whose host was down at boot is not retried
  automatically (operator restarts the team).
- **Allow-list** — a lead may spawn on its own host, else the team's
  `execHostAllow`, else the role's (read live). `PATCH /orchestrators/:id`
  `{execHostAllow}`; roles carry `execHostAllow`.
- **Plugins** — `api.agentAssets.basePathFor({sessionId|execHostId})`.
- **Shutdown** — a process shutdown no longer persists the dying sessions'
  terminal status (a latent race on every transport); the exit-time transcript
  read is skipped.
- Real check on the first host: health `ok` in 0.95 s; per-host availability
  correct; capacity refusal; agent crash classified in 15 ms with the master
  kept; broken key → `transport-lost`, spawn refused in 0.1 s, restart
  resumes once fixed, or marks rows `host-unavailable` while still broken.

## 14. Closing notes (Lots 4–5, final review round)

- **Lot 4 (UI)** — host selector next to the provider selector (team
  creation, add-worker, roles), SPAWN HOSTS allow-list chips, EXEC HOSTS block
  in a team's CONFIG tab, host badges on map nodes and agent headers, read-only
  Settings ▸ HOSTS panel with CHECK NOW. Hidden entirely when only the built-in
  host exists. Health has a fourth state, `unknown` (never checked).
- **Lot 5 (docs)** — `docs/deploy/exec-hosts.{en,fr}.md`. `exec-hosts.json`
  has a required `home` field (default root of the CLI state dirs); crons have
  no host field (a cron-launched team uses its role's host).
- **Final review round** — a hostile host could freeze the server with a FIFO
  planted in its export: every server-side file access under a host mount now
  goes through `exec-hosts/safe-fs.ts` (`O_NOFOLLOW|O_NONBLOCK`, regular files
  only, size caps, delete-then-`O_EXCL` writes), and the mount must also carry
  `nodev,nosuid`. A requested stop of a remote session now runs the orphan
  kill (5 s after exit, never blocking the stop). Masters of hosts removed from
  the file are closed once unused.
- Final E2E through the UI on the first host: health check 363 ms; team
  created from the dialog, lead up in ~5 s, worker in ~1 s, file edited on the
  host and reported over team-comms; STOP TEAM left no marked process (a
  planted TERM-ignoring process was killed ~8 s after the stop); no tunnel
  listener left after shutdown.

Follow-ups (not blocking):
- `./install.sh` re-runs only its own compose files and drops an operator's
  extra file mounting the export and key — make it a kit option.
- Cron-level host selection (§6).
- A lead whose host was down at boot is not retried automatically.
- Silent network drop never tested (needs firewall changes on the host).
- Desktop map: in a two-agent team the worker node can be cut at the top.

## 15. Consistency pass (mixed teams, lead discovery)

- **Lead discovery** — `team.spawn_worker`'s description still said a lead
  may only use its own host, and a lead had no way to learn host ids.
  `team.whoami` now returns `exec_host` and, for the lead,
  `spawnable_exec_hosts` (own host first, then the allow-list, with health and
  `max_agents`) from `Orchestrator.spawnableExecHosts`, the same list
  `mayLeadSpawnOn` checks; the lead preamble points there and
  `PERMISSION_DENIED` names the allowed hosts.
- **Error codes** — `team.spawn_worker` maps exec-host failures through
  `execHostHttpError`, so MCP and REST share `HOST_UNAVAILABLE`,
  `HOST_AT_CAPACITY`, `INVALID_EXEC_HOST` and the new `CWD_NOT_ON_HOST`
  (`ExecHostCwdError`, was a misleading "misconfigured" config error).
- **One tree per team, both directions** — a built-in session whose cwd is
  under a remote host's mount is refused unless that mount sits inside the
  server's workspace. A mixed team (built-in lead, remote workers) therefore
  needs the export mounted under the workspace; the deploy guide says so
  (§5.2, §7.1). Inheriting the lead's cwd onto another host fails with a clear
  `CWD_NOT_ON_HOST` instead of reinterpreting the path.
- **Team host fixed at creation** — the resolved host (body > role > built-in)
  is stored as the team default, so editing a role's host no longer re-targets
  existing teams' new workers and restarts.
- Code graph's preamble section is stripped for sessions whose cwd is under a
  host mount (it never indexes those trees). The New Team dialog's CWD hint
  follows a remote host's workspace.
- `builtin-freeze` scrubs the dumped env keys from the test process: the
  snapshot had captured the developer's inherited `CLAUDE*`/`TERM` values
  (machine-specific, and a secret on `-u`). Only those inherited lines left the
  snapshot.
- E2E on the first host, mixed layout (server workspace containing the mount):
  built-in lead read `spawnable_exec_hosts`, got `PERMISSION_DENIED (allowed:
  builtin, <host>)` for an unknown id, spawned a worker on the remote host without
  a cwd; the worker edited the shared README there and reported over
  team-comms; a REST add-worker on the remote host inherited the same tree;
  stop left no process on the host, shutdown no ssh process.

### 15.1 codex on a remote host

First real codex worker on the host (lead on the built-in host):
- **NFS write delegations vs `O_NONBLOCK`** — the server's NFS client keeps
  a write delegation on a file it has just written through the mount; a
  local open on the host must recall it. A blocking open waits (ms), but
  codex opens `config.toml` with `O_NONBLOCK` and got EAGAIN ("Failed to read
  config file … Resource temporarily unavailable", every fresh session).
  The remote command now opens the session's config dir files and MCP config
  once, blocking, before exec (`settlePaths`, user-defined hosts only — the
  built-in command is unchanged).
- **Default model per host** — `resolveAgentDefaults` takes the session's
  host and asks `defaultModelOn(host)` when no layer names a model (worker
  spawn, lead start/resume, REST team creation, plugin `teams.create`); it
  had always used the built-in host's catalogue, so a codex worker got a
  model only the server's account lists.
- **codex family default** — when the account no longer lists the pinned
  `gpt-5.x` family, the default is the CLI cache's first listed model
  instead of the `gpt-5.5` floor (which the API refuses).
- `team.spawn_worker` returns the worker's `exec_host`.
- E2E: claude lead (built-in) → codex worker on the remote host, default
  model taken from that host's account; README edited there and reported
  over team-comms; stop left no process on the host.
