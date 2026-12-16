# Changelog

All notable changes to swarm-os are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
(while the version is `0.x`, a minor bump may contain breaking changes).

> **Note on older releases.** The repository moved from a personal account to
> `github.com/Nyyyxius/swarm-os` in v0.10.4. Tags up to and including v0.10.3
> reference the old image path `ghcr.io/luminis1986/swarm-os`, which no longer
> exists: their installers and compose files are not installable as-is. Install
> v0.10.4 or later, whose image lives at `ghcr.io/nyyyxius/swarm-os`.
>
> The tags v0.4.0, v0.5.0, v0.10.0 and v0.10.1 were never published on GitHub
> (v0.10.2 was never tagged); the compare links for those versions point at
> their release commits instead.

## [Unreleased]

## [0.15.0] - 2026-12-16

### Added

- `kilo` agent provider: agents on Kilo CLI (`@kilocode/cli`), with models
  through the Kilo Gateway. Same shape and same limits as `opencode`, which it
  forks. It needs a Kilo API key, entered in SETTINGS ▸ KILO (fallback:
  `SWARM_OS_KILO_API_KEY`): a `kilo` sign-in on the host is not used. Kilo's
  telemetry and default plugins are turned off. `pnpm verify:kilo` checks a new
  CLI release against the adapter.

## [0.14.1] - 2026-12-16

### Fixed

- The release image build pulls its Docker Hub images (QEMU's binfmt,
  BuildKit, the Node base image) through the `mirror.gcr.io` mirror: Docker
  Hub's anonymous rate limit (429) on the shared GitHub runners blocked the
  v0.14.0 build. **v0.14.0 has no image and no GitHub Release**: v0.14.1 is
  the first published version with the 0.14.0 changes below.

## [0.14.0] - 2026-12-16

### Added

- Connectors v2: a role can hold several connections, each with its own id
  (`cn_…`), label, enable switch, inbound / notify / approvals toggles and
  access list. Plugins implement the v2 provider contract (`apiVersion: 2`);
  v1 plugins keep working with one connection per team. MCP tools
  `connector.list`, `connector.send`, `connector.react` and
  `connector.create_thread` (`discord.*` tools stay as deprecated aliases).
- Approval cards are posted on every connection with approvals on; the first
  decision wins and the other cards are settled.
- `SWARM_OS_CONNECTOR_OP_TIMEOUT_MS` (default 60000): cap of one connector
  subscribe / unsubscribe operation.
- Plugins dropped into the plugins folder get their dependencies installed in
  the background (status `installing`); a failed install is retried only when
  the plugin is enabled again.
- Official Slack connector plugin (`plugins/slack/`, installed like any plugin:
  git + `subdir`, `.tgz` upload, or folder + scan). Socket Mode with one
  connection per app token shared by every team, several Slack connections per
  role, threads, ⏳ acknowledgement, Markdown → mrkdwn without mass mentions,
  approval cards with buttons (plus ✅ ♾️ ❌ reactions and replies in the
  card's thread), system notifications, error reasons, reconnection watchdog
  and catch-up of the messages missed during a disconnection. README in French
  with the Slack app manifest.
- Official Google Chat connector plugin (`plugins/google-chat/`, installed like
  any plugin). Pub/Sub pull (no public URL) with one pull per subscription
  shared by every team, several spaces or direct messages per role, threads,
  Markdown → Chat text without `<users/all>`, approval cards (Cards v2) with
  buttons and replies in the card's thread, card notifications, error reasons,
  automatic restart of the pull. README in French with the Google Cloud setup
  (Workspace account required).
- The roles page shows an allow-list example in the id format of the
  connection's platform (Google Chat ids are long numbers).
- Official plugins under `plugins/` are tested by `pnpm test` (Vitest project
  `plugins`).
- Connector providers can report why a connection is in error
  (`failure()`); the roles page shows the reason next to the status
  (`GET /roles/:id/connectors/status` → `errors`).
- A connector plugin can refuse a call on purpose (error marked
  `connectorRefusal: true`, e.g. `THREAD_NOT_IN_CHANNEL`): the agent gets the
  message and the refusal is not counted as a plugin crash.

### Changed

- The `examples/plugins/slack-bridge` example is described as a minimal v1
  teaching example; use `plugins/slack` in production. Both declare the
  `slack` connector type, so only one can be enabled at a time.
- Enabling a plugin that declares a connector type already provided by
  another active plugin now fails (422, the error names that plugin) instead
  of silently taking the type over; the owner keeps it.
- Discord messages sent by agents no longer notify `@here`, `@everyone` or
  roles: only user mentions are kept.
- A `thread_id` equal to the channel itself (or a thread of another channel)
  is now refused with `THREAD_NOT_IN_CHANNEL`, for the lead too. It used to
  post at the channel root.
- The Discord `webhookUrl` is masked in API responses like other secrets;
  saving the masked value keeps the stored one.
- Inbound access list: new connections are closed until users are allowed.
  Existing Discord connections are migrated once with `allowAll` (the UI warns
  about it).
- A stored connector secret is kept on save, duplicate or test only when the
  connection's URL / host fields are unchanged; otherwise it must be entered
  again (`SECRET_REENTRY_REQUIRED`).

### Upgrade notes

- Going back to an older version and then upgrading again: a Discord
  connection edited under the older version has no id and is read back
  closed (empty access list). Discord then ignores incoming messages until an
  operator re-opens the connection's access list (log warning
  `roles.connectors_unidentified_repaired`).
- The `/data` state directory must be owned by the container's `node` user
  (uid 1000 by default).

### Fixed

- `session.waiting` notifications post the CLI's sentence ("Claude is waiting
  for your input") instead of the whole raw hook payload.
- A notification kind left out of a connection's explicit `notify` list is no
  longer re-routed to the instance Discord webhook.

## [0.13.0] - 2026-12-14

### Added

- Execution hosts: run chosen teams, roles or workers on other machines over
  SSH while the server stays put. Hosts are declared in
  `<dataDir>/exec-hosts.json` (reloaded without restart), each exporting one
  directory over NFS to the server and reached through one supervised SSH
  master carrying the MCP and hook tunnels. Per-host hook token, mandatory
  `nosymfollow,nodev,nosuid` mount, lead spawn allow-list (a lead sees its
  options in `team.whoami` and passes `exec_host` to `team.spawn_worker`), per-host provider
  availability and health check (`GET /exec-hosts`,
  `POST /exec-hosts/:id/check`, `GET /providers?execHost=`), `maxAgents` cap,
  in-place resume after a link loss with orphan cleanup. opencode is not
  supported on remote hosts. Guide: `docs/deploy/exec-hosts.en.md`.
- codex family aliases `astra`, `sol`, `luna` and `terra`: like claude's
  `opus` / `sonnet`, each runs the newest version of that line the account
  offers on the agent's machine (`docs/model-aliases.md`).
- Remote exec hosts and the `ssh` transport to a Windows host share one host
  model: the built-in host carries `SWARM_OS_HOST_OS`; user-defined hosts are
  always POSIX.

### Fixed

- codex: the default model no longer falls back to `gpt-5.5` once the
  logged-in ChatGPT account stops listing the `gpt-5.x` line (the worker
  died on "model is not supported"); it takes the CLI's own first listed
  model instead.

## [0.12.0] - 2026-12-09

### Added

- `ssh` transport to a Windows host: agents run on the host's own
  `claude.exe` and profile through Win32-OpenSSH, started by a PowerShell
  launcher instead of `bash -lc`. Host paths are drive paths
  (`C:/Users/...`). Claude only for now; codex, gemini and opencode report
  themselves unavailable on a Windows host.
- `SWARM_OS_HOST_OS` (`posix` or `windows`, inferred from the host paths when
  unset) and `SWARM_OS_HOOK_URL` (where the agents' hooks post back; defaults
  to the host-mapped UI port).
- `install.ps1` offers the `ssh` transport: it generates a dedicated key and
  sets up sshd (loopback only) through `scripts/windows-host-sshd.ps1`, behind
  a UAC prompt.

### Changed

- One-click updates report `HOST IS WINDOWS` on a Windows ssh host (the
  updater is a bash script); update with `install.ps1` instead.

### Fixed

- Vitest configs resolve their root with `fileURLToPath`, so the test suites
  run on Windows too.

## [0.11.0] - 2026-11-13

### Added

- Public container image: `ghcr.io/nyyyxius/swarm-os` can be pulled
  anonymously; installers and docs no longer ask for a GitHub token.
- `linux/arm64` image alongside `linux/amd64`.
- Update detection works without a token (the public GitHub releases API is
  queried anonymously); `SWARM_OS_GITHUB_TOKEN` is now optional and only
  raises the rate limit.
- Windows installer, `install.ps1` (PowerShell, Docker Desktop, `local`
  transport), runnable with `irm … | iex`.
- Continuous integration: lint, typecheck, tests and build on every pull
  request.
- Security policy (`SECURITY.md`) with private vulnerability reporting.
- Contributor documentation: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, this
  changelog, issue and pull request templates, and a documentation index
  (`docs/README.md`).

### Changed

- Relicensed from a proprietary license to MIT. Releases up to and including
  v0.10.4 were published under the previous license.
- Installers and the image install Claude Code with its native installer
  instead of `npm`.
- The deploy kit is fetched from the public repository without a token.
- Internal plans, phase reports and design history moved to `docs/internal/`.

## [0.10.4] - 2026-11-09

### Changed

- Repository transferred to `github.com/Nyyyxius/swarm-os`; the image is now
  published as `ghcr.io/nyyyxius/swarm-os`, and the update checker, installers,
  docs and examples point there.
- The Tailscale host name is read from the local `.env`
  (`SWARM_OS_TAILNET_HOST`) instead of being written in the repository.

## [0.10.3] - 2026-10-26

### Added

- Per-call API usage ledger for `claude` agents, with per-call charts in the
  monitoring band and a CALL USAGE panel.

### Fixed

- The context gauge no longer shows the previous context after a
  `/compact` or `/clear`.

## 0.10.2 - 2026-09-26

Released as a version-bump commit only; there is no `v0.10.2` tag.

### Added

- Per-role tool lists: a role can pin the built-in tools of its lead and
  workers (`--tools`) and narrow the team-comms tools they see.
- On-demand tool loading (ToolSearch) for `claude` sessions, except on Haiku,
  which cuts the context used by tool definitions.

### Fixed

- Workers no longer confuse `team.send_message` with Claude Code's native
  `SendMessage` tool.

## [0.10.1] - 2026-09-26

### Added

- After a server-initiated `/compact`, the agent is told to resume the work it
  had in progress (`SWARM_OS_CONTINUE_AFTER_COMPACT`, on by default).
- Separate auto-compact threshold for workers, off by default.

## [0.10.0] - 2026-09-23

### Added

- Built-in features (code graph, monitoring, approvals, board, memory, IDE) can
  be disabled, uninstalled and reinstalled at runtime, without a restart.
- Context-threshold auto-compact: a lead whose context passes its role's
  threshold is compacted at its next idle boundary.
- Model family aliases: new agents follow the latest Opus / Sonnet / Fable
  model automatically.

## [0.9.2] - 2026-09-23

### Added

- Discord: automatic ⏳ acknowledgement on inbound messages, and worker-scoped
  reaction and thread tools.
- `setup.sh`: a full-screen guided installer, including the choice of the host
  account that runs the instance.

### Fixed

- PTY injections no longer start with a carriage return, which Claude Code
  2.1.277 and later treated as an empty submit.

## [0.9.1] - 2026-09-01

### Added

- Plugin API `api.crons.*` (capability `crons`): plugins can manage agent crons.

## [0.9.0] - 2026-09-01

### Added

- First-class agent crons: a dedicated `#/crons` screen to create, edit and
  pause crons, script crons with run history, and migration of the former
  per-role cadence.

## [0.8.1] - 2026-08-31

### Fixed

- Under the `ssh` transport, agent hooks are routed to the deployment's host
  port instead of whatever listens on `127.0.0.1:8787`.

## [0.8.0] - 2026-08-30

### Added

- Agent monitoring: context usage and history, messages handled, inbox depth,
  operator compact/clear, system gauges, cost tracking with budgets and a
  reaper.
- Example plugin `gemini-api`.

## [0.7.0] - 2026-08-26

### Added

- Multi-provider agents: `codex`, `gemini` and `opencode` alongside `claude`,
  selectable per team and per agent, with a live model catalogue.
- Shared knowledge-graph memory for all agents, with typed relations and
  semantic search.
- Durable per-team task board (Kanban), driven by the agents through MCP tools.
- Human-in-the-loop approval queue, resolvable from the web UI or Discord.
- Code knowledge graph (Graphify indexer) with MCP tools and a `#/graph` page.
- Importable skills library: git, npm and marketplace sources, trust levels and
  review, activation per role, team or session, export and packs.
- Command launcher (⌘K) replacing most top-bar buttons.
- Guided installer and one-command bootstrap (`curl … | bash`).
- Example plugin `novelai`.

### Changed

- Each instance gets its own MCP port.

## [0.6.0] - 2026-07-26

### Added

- Update system: detection of new image and plugin releases, a warning to
  running teams, and one-click update from the UI.
- `/info` reports the real version, commit and image.
- Example plugin `discord-agent` (Discord text and voice bound to a lead).

## [0.5.0] - 2026-07-22

### Added

- Plugins: detached long-running host jobs (`spawnJob` / `jobStatus` /
  `killJob`).
- Plugins: install from a subdirectory of a git repository.

## [0.4.0] - 2026-07-16

### Added

- Plugins: free-form notifications (`notify.custom`), host command execution
  over SSH (`host-exec`), iframe UI panels (`uiPanels`) and per-plugin SQLite
  tables (`db-tables`).

### Fixed

- `host-exec` kills the remote process on timeout.

## [0.3.0] - 2026-07-15

### Added

- Installable plugin system: hot-loaded ESM plugins with capability grants,
  npm / git / upload sources, MCP tools, HTTP routes, channel connectors, a
  management page, the `@swarm-os/plugin-sdk` types and the `echo` and
  `slack-bridge` examples.

## [0.2.0] - 2026-07-07

### Added

- Mobile UI with feature parity with the desktop UI.

### Fixed

- Agents freezing under Claude Code 2.1.201.

## [0.1.0] - 2026-06-24

First versioned release: the MVP plus everything built on it until then.

### Added

- Teams of one lead and N workers running the Claude Code CLI in PTYs, with an
  in-memory mailbox exposed over MCP, REST and WebSocket APIs, SQLite
  persistence and boot recovery, Discord notifications, and a Docker image.
- Desktop web UI with live terminals, roles as reusable team templates,
  cross-team messaging between leads, and a bidirectional Discord bot per role.
- `ssh` agent transport (agents run on the host), team restart, per-role cron
  cadence, `/clear` and `/compact` at task boundaries, and VS Code web under
  `/ide`.
- Third-party deployment kit: `install.sh`, `.env`-driven compose file,
  bilingual install and usage guides, and image publishing to GHCR.

[Unreleased]: https://github.com/Nyyyxius/swarm-os/compare/v0.15.0...HEAD
[0.15.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/Nyyyxius/swarm-os/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.10.4...v0.11.0
[0.10.4]: https://github.com/Nyyyxius/swarm-os/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/Nyyyxius/swarm-os/compare/7a3440e...v0.10.3
[0.10.1]: https://github.com/Nyyyxius/swarm-os/compare/87b63cc...7a3440e
[0.10.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.9.2...87b63cc
[0.9.2]: https://github.com/Nyyyxius/swarm-os/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/Nyyyxius/swarm-os/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/Nyyyxius/swarm-os/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Nyyyxius/swarm-os/compare/4336b61...v0.6.0
[0.5.0]: https://github.com/Nyyyxius/swarm-os/compare/aab69f0...4336b61
[0.4.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.3.0...aab69f0
[0.3.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Nyyyxius/swarm-os/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Nyyyxius/swarm-os/releases/tag/v0.1.0
