# swarm-os — Execution hosts (EN)

Run some of an instance's agents **on other machines**, reached over SSH, while
the swarm-os server, its UI, its database and every other team stay where they
are. One instance, one task board, one team-comms bus, one cost ledger — the
agent processes (and the builds, tests and containers they launch) just run
somewhere with more CPU and RAM.

French version: [exec-hosts.fr.md](exec-hosts.fr.md). Install and transport
basics: [install.en.md](install.en.md).

---

## 1. When to use it — and when not to

Use execution hosts when:

- the server hosting swarm-os runs out of CPU or RAM because of what the
  **agents** do (the server process itself is cheap);
- you want some teams, roles or single workers on a bigger machine and the rest
  where they are;
- you can give that machine a private network link to the server (a VPN such as
  Tailscale or WireGuard) and root access once, for the setup.

Do **not** use them when one bigger machine would do: move the whole instance
there instead (back up `/data`, reinstall, restore — [usage.en.md](usage.en.md)).
That is simpler, has no network in the middle, and adds nothing to secure.

How it works, in one paragraph: each host is declared in
`<dataDir>/exec-hosts.json`. The host **exports one directory** over NFS to the
server only; it holds the teams' working trees (`workspace/`) and the
per-session files the server writes for that host's agents (`runtime/`). The
server keeps **one SSH connection per host** (a multiplexing master) carrying
two reverse tunnels — the MCP endpoint and a hook-only endpoint — and starts
each agent through it with `ssh -tt … bash -lc '…'`. The database never leaves
the server.

Limits of this version:

- **opencode and kilo cannot run on a remote host** (they are reported unavailable there);
  `claude`, `codex` and `gemini` can.
- No automatic placement, no live migration: you choose the host, and a session
  stays on the host it started on.
- Codegraph is disabled for trees under a host mount (§7).
- Plugin `host-exec` jobs and one-click updates stay on the built-in host.
- One host account per instance: two instances sharing the same CLI login on a
  host would race on its OAuth refresh — unsupported.

---

## 2. Security model — read this first

**An agent on a host runs with that account's full privileges.** Agents run
with their permission prompts off, so anything the host account can do, an
agent can do. Hence:

- a **dedicated, unprivileged account** on the host (`swarm-agent` below), with
  **no sudo**, no personal SSH keys, no cloud credentials — only the CLI logins
  the agents need;
- a **dedicated SSH key per host**, used for nothing else, with no passphrase
  (the server cannot type one);
- the root steps of this guide (NFS, sshd) are done once by you, not by that
  account.

What a compromised host (or a misbehaving agent on it) **can** do:

- anything the `swarm-agent` account can do on that machine, including reading
  the CLI logins stored there;
- read and change every tree under its export, and every file the server writes
  there for its sessions — including their secret env files (`runtime/`, mode
  0600, deleted when the session is removed);
- call the MCP tools and send hooks **as the sessions running on that host**.

What it **cannot** do:

- **reach the swarm-os API**: only the MCP and hook endpoints are tunnelled, the
  main port never is;
- **act on sessions elsewhere through hooks**: each host gets its own hook token
  (derived from the instance's), and a hook is accepted only for a session that
  runs on that token's host; a `transcript_path` outside the session's own
  directory is refused;
- **make the server follow a symlink or open a special file** it planted in the
  export: the server mounts it with `nosymfollow,nodev,nosuid` (mandatory — a
  host mounted without them is refused, §5), opens files there without following
  links and only if they are regular files (a FIFO fails at once instead of
  blocking the server; a per-session file the host swapped for something else,
  such as codex's `config.toml`, is removed and written again), and checks that
  the export's top-level directories are real directories;
- **start agents on other machines**: a lead may spawn workers only on its own
  host or on hosts its team (or role) allow-lists (§7.2). By default a lead on a
  remote host cannot spawn on the built-in host, next to the server.

One exposure on the **server** side: the export is mounted with `all_squash`, so
every write through the mount lands as the host's agent account, whoever makes
it. **Any local user on the server who can reach the mount point acts as that
account** on the host's files. Keep the mount point under a directory only the
instance's account can enter (`0700`, §5.1).

The forwarded ports listen on the host's **loopback**, which any local user of
that host can reach — one more reason for a dedicated machine or at least a
dedicated account, and the reason for the per-host hook token.

---

## 3. Before you start

On the **host** (Linux; the guide uses Debian/Ubuntu package names):

- an SSH server, `bash`, `curl` (without it hooks cannot reach the server, and
  the host shows as `degraded`), `procps` (`pgrep`), `coreutils` (`timeout`);
- `nfs-kernel-server`;
- a private network link to the server.

On the **server**: `nfs-common`, and a kernel and `mount` recent enough for the
`nosymfollow` option (Linux 5.10+, util-linux 2.37+).

Placeholders used below — replace them with your own:

| Placeholder | Meaning |
|---|---|
| `agent-host` | the host's id in swarm-os |
| `swarm-agent` | the dedicated account on the host |
| `/srv/swarm-exec` | the exported directory on the host (`hostRoot`) |
| `100.x.y.z` | the host's private-network address |
| `100.a.b.c` | the server's private-network address |
| `/mnt/swarm-exec/agent-host` | where the server mounts the export |

---

## 4. Host setup

All commands run on the host, as root unless stated.

### 4.1 The account

```sh
adduser --disabled-password --gecos "" swarm-agent   # no sudo group
id -u swarm-agent; id -g swarm-agent                 # needed for the export
```

Its login shell must be `bash`: every agent and every check runs under
`bash -lc`, so what is on the account's `PATH` in a **login** shell is what
swarm-os sees.

### 4.2 Provider CLIs and their logins

Install and log in each CLI **as that account** (`sudo -iu swarm-agent`).

**claude** — the native installer puts it in `~/.local/bin`:

```sh
curl -fsSL https://claude.ai/install.sh | bash
```

Make sure `~/.local/bin` is on the login-shell `PATH` (`bash -lc 'command -v
claude'` must print it). On Debian/Ubuntu `~/.profile` adds it when the
directory exists — but `~/.profile` is skipped if a `~/.bash_profile` or
`~/.bash_login` exists.

Then log in, either interactively (`claude`, then follow the login), or with a
long-lived token. One way to provide that token:

```sh
claude setup-token                       # prints a long-lived OAuth token
install -m 0600 /dev/null ~/.claude-token.env
echo 'export CLAUDE_CODE_OAUTH_TOKEN=<token>' > ~/.claude-token.env
echo '[ -f ~/.claude-token.env ] && . ~/.claude-token.env' >> ~/.profile
```

An `ANTHROPIC_API_KEY` in that environment makes claude bill the API account
instead of the subscription: set one only if that is what you intend.

**codex / gemini** — install them so that `bash -lc 'command -v codex'` finds
them, and log in as `swarm-agent` exactly as on the built-in host (see
[../providers.md](../providers.md)). A gemini login with a Google account is
detected by the host check and used automatically (`oauth-personal`).

The CLIs must work non-interactively once logged in: run each one once by hand
as `swarm-agent` and get past any first-run prompt.

### 4.3 The server's key

On the server, generate one key for this host, readable by the account the
instance runs as (uid 1000 by default):

```sh
mkdir -p ~/.swarm-os/exec-keys && chmod 700 ~/.swarm-os/exec-keys
ssh-keygen -t ed25519 -N "" -C "swarm-os exec host agent-host" \
  -f ~/.swarm-os/exec-keys/agent-host
```

On the host, authorise its public key for `swarm-agent`:

```sh
install -d -m 0700 -o swarm-agent -g swarm-agent ~swarm-agent/.ssh
cat agent-host.pub >> ~swarm-agent/.ssh/authorized_keys   # the .pub copied over
chown swarm-agent: ~swarm-agent/.ssh/authorized_keys; chmod 600 ~swarm-agent/.ssh/authorized_keys
```

Optionally prefix the key line with `from="100.a.b.c"` so it only works from the
server.

### 4.4 sshd keepalive — mandatory

Add to `/etc/ssh/sshd_config` (at the end, or in a file under
`/etc/ssh/sshd_config.d/`):

```
Match User swarm-agent
    ClientAliveInterval 15
    ClientAliveCountMax 3
```

then `sshd -t && systemctl reload ssh` (`sshd` on some distributions).

Why it is not optional: when the network between server and host drops
silently, the server notices within ~45 s and wants to resume the agents — but
the host side does not know the connection is dead. Without these lines sshd
only finds out through TCP keepalive, **up to about two hours** later. Until
then the old agent processes keep running (orphans), and the old reverse tunnels
keep their ports bound, so the server cannot re-create its connection ("port in
use") and the in-place resume eventually gives up. With them, both are cleaned
up about 80 s after the drop.

Remote port forwarding must stay allowed for that account (`AllowTcpForwarding`
`yes`, the default, or `remote`).

### 4.5 The NFS export

Only NFSv4, only on the private address, only to the server.

`/etc/nfs.conf`, section `[nfsd]`:

```ini
[nfsd]
vers3=n
host=100.x.y.z
```

If nothing else on the host needs NFSv3, mask the RPC services NFSv4 does not
use (on a machine without a firewall they would otherwise listen on every
interface):

```sh
systemctl mask --now rpcbind.service rpcbind.socket rpc-statd.service
```

Because the server listens on the VPN address, it must start after the VPN.
`systemctl edit nfs-server`, then add (with your VPN's unit name, e.g.
`tailscaled.service` or `wg-quick@wg0.service`):

```ini
[Unit]
After=tailscaled.service
Wants=tailscaled.service
```

The exported directory and its layout, owned by the agent account:

```sh
install -d -m 0700 -o swarm-agent -g swarm-agent \
  /srv/swarm-exec /srv/swarm-exec/workspace /srv/swarm-exec/runtime
```

- `workspace/` — the teams' working trees on this host. Clone repositories here,
  on the host (§7.4).
- `runtime/` — written by the server (per-session config dirs, `mcp.json`,
  secret env files, pid files, health markers, the claude trust seed). Do not
  put anything there yourself.

`/etc/exports` (uid/gid from §4.1):

```
/srv/swarm-exec  100.a.b.c(rw,sync,no_subtree_check,all_squash,anonuid=1001,anongid=1001)
```

```sh
exportfs -ra
systemctl restart nfs-server
ss -ltn | grep 2049          # must show 100.x.y.z:2049 only
```

`all_squash` maps every write from the server to the agent account, so file
ownership needs no uid mapping (and see §2 for what that means on the server).
`sync` is the safe choice; it is also why writing many small files through the
mount is slow (§7.4).

---

## 5. Server setup

### 5.1 Mount the export

```sh
sudo install -d -m 0700 -o <instance-account> /mnt/swarm-exec
sudo install -d /mnt/swarm-exec/agent-host
```

`/etc/fstab`:

```
100.x.y.z:/srv/swarm-exec  /mnt/swarm-exec/agent-host  nfs4  soft,timeo=50,retrans=2,vers=4.2,proto=tcp,noatime,actimeo=60,nconnect=4,nosymfollow,nodev,nosuid,_netdev,nofail  0  0
```

```sh
sudo mount /mnt/swarm-exec/agent-host
findmnt -no OPTIONS /mnt/swarm-exec/agent-host | tr , '\n' | grep -xE 'nosymfollow|nodev|nosuid'   # three lines
```

Why each option matters:

- **`nosymfollow`, `nodev`, `nosuid` — all three mandatory.** The host writes
  in its export too, so a hostile host can plant symlinks (to make the server
  read or write its own files), device nodes, FIFOs or set-uid files there.
  These options make the kernel refuse to follow any symlink, open any device
  or honour any set-uid bit on that mount. swarm-os reads the mount table before
  using a host and marks it `down` (`mount-unsafe`) if one is missing. As
  defence in depth it also opens files under the mount without following
  links, non-blocking, and only if they are regular files.
- **`soft,timeo=50,retrans=2`** — if the host vanishes, file calls fail after
  ~15 s with `EIO` instead of hanging for ever. A `hard` mount on a dead host
  would freeze the whole server, local teams included.
- `vers=4.2,proto=tcp` — NFSv4 only; `noatime,actimeo=60,nconnect=4` — cut the
  latency of reads through the mount roughly in half.
- `_netdev,nofail` — the server boots even when the host is unreachable. If the
  VPN comes up late, add `x-systemd.after=<vpn unit>`.

The `0700` parent directory is what keeps other local users of the server out
of the mount (§2).

### 5.2 Docker deployments

The container must see the export and the key. Mount the export **on the host
OS** (above) and bind it into the container with `rslave` propagation, so a
remount on the host (after a reboot or a network outage) reaches the running
container. Bind the parent directory, so hosts added later appear too. Write an
extra compose file next to your kit, e.g. `docker-compose.exec-hosts.yml`:

```yaml
services:
  swarm-os:
    volumes:
      - type: bind
        source: /mnt/swarm-exec
        target: /exec-hosts
        bind:
          propagation: rslave
      - ${HOME}/.swarm-os/exec-keys:/exec-keys:ro
```

and deploy with it added to your usual files:

```sh
docker compose --env-file .env -f examples/docker-compose.dist.yml \
  [-f examples/docker-compose.ssh.yml] -f docker-compose.exec-hosts.yml up -d
```

`./install.sh` only passes its own compose files: after running it again, re-run
the command above. The one-click update reuses the files the running container
was created with, so it keeps this one.

Paths in `exec-hosts.json` are **container** paths: here `mount` is
`/exec-hosts/agent-host` and `keyPath` is `/exec-keys/agent-host`.

This layout keeps each team on one machine. For **mixed teams** — a lead on the
built-in host whose workers run on `agent-host`, all in the same tree (§7.1) —
the lead's directory must be both under the server's workspace and on the
host, so bind the export **under the container's workspace** instead:
`target: /workspace/.exec-hosts`, and `mount` becomes
`/workspace/.exec-hosts/agent-host`. (Under the `ssh` built-in transport, see
§5.3, which needs the same.)

### 5.3 Under the `ssh` built-in transport

When the instance itself runs with `SWARM_OS_AGENT_TRANSPORT=ssh`, the built-in
agents run on the server's host OS and see host paths, not container paths. For
them to see a remote host's tree (a lead on the built-in host with workers on
`agent-host`, for instance), mount the export **on the host OS under
`SWARM_OS_HOST_WORKSPACE_ROOT`** (your `WORKSPACE_PATH`), e.g.
`$WORKSPACE_PATH/.exec-hosts/agent-host`, and give the workspace bind `rslave`
propagation:

```yaml
services:
  swarm-os:
    volumes:
      - type: bind
        source: ${WORKSPACE_PATH}
        target: /workspace
        bind:
          propagation: rslave
      - ${HOME}/.swarm-os/exec-keys:/exec-keys:ro
```

`mount` in `exec-hosts.json` is then `/workspace/.exec-hosts/agent-host`. If the
export is mounted only inside the container, or the bind does not propagate, a
built-in agent sent there finds an empty directory and works in it without
complaint. Keep the directory holding the mount point `0700` (§2).

---

## 6. `exec-hosts.json`

The file lives in the instance's data directory: `/data/exec-hosts.json` in the
container, i.e. `$DATA_PATH/exec-hosts.json` on the server. No file means no
extra host; the built-in host (id `builtin`, whatever the env transport says)
always exists.

```json
{
  "hosts": [
    {
      "id": "agent-host",
      "ssh": {
        "target": "swarm-agent@100.x.y.z",
        "keyPath": "/exec-keys/agent-host",
        "port": 22
      },
      "mount": "/exec-hosts/agent-host",
      "hostRoot": "/srv/swarm-exec",
      "home": "/home/swarm-agent",
      "maxAgents": 6
    }
  ]
}
```

| Field | Required | Default | Meaning and rules |
|---|---|---|---|
| `id` | yes | — | Slug: lowercase letters, digits and dashes, starts with a letter or digit, max 31 chars. Unique. `builtin` is reserved. Stored on sessions, teams and roles — renaming a host orphans them. |
| `enabled` | no | `true` | `false` refuses new sessions on the host with an explicit error (§9). |
| `ssh.target` | yes | — | `user@address`. No whitespace or quotes, must not start with `-`. |
| `ssh.keyPath` | yes | — | Absolute path of the private key **in the server process' filesystem** (the container's, under Docker). |
| `ssh.port` | no | `22` | 1–65535. |
| `mount` | yes | — | Absolute server-side path where the export is mounted. Must not overlap another host's `mount`, must not be inside or contain the data directory, and must not contain the workspace root (it may sit *under* it, §5.3). |
| `hostRoot` | yes | — | The exported directory as the host sees it. Agents' paths are `mount/…` rewritten to `hostRoot/…`. |
| `home` | yes | — | Home of the agent account on the host. The CLI state dirs default under it. |
| `dirs.claude` / `dirs.codex` / `dirs.gemini` | no | `<home>/.claude`, `<home>/.codex`, `<home>/.gemini` | Overrides of the host-side CLI state directories. |
| `geminiAuthType` | no | detected | gemini's `security.auth.selectedType` on this host. Unset: `oauth-personal` when the host check finds gemini OAuth credentials, else gemini's usual default. |
| `remotePorts.mcp` / `remotePorts.hook` | no | derived | Host-side loopback ports of the two tunnels. Both or neither; they must differ. The default is a stable pair in 20000–39999 derived from the instance name (`SWARM_OS_PROJECT_NAME`) and the host id, so two instances using one host do not collide. |
| `maxAgents` | no | none | Cap on live sessions on this host, across all teams. Integer ≥ 1, or `null`. |

All paths must be absolute; trailing slashes are dropped. Unknown keys are
rejected (a typo is an error, not ignored).

**Reload.** The file is re-read lazily — on the next spawn, check or listing
after its modification time or size changed. No restart, no watcher. An
**invalid** file does not take hosts away: the last valid version stays in use
and the error is shown by `GET /exec-hosts` (`fileError`) and in the UI. Deleting
the file removes every user-defined host.

**Host keys.** The first connection accepts and pins the host's SSH key
(`accept-new`) in `<dataDir>/ssh/known_hosts.<id>`, which survives container
re-creation. `GET /exec-hosts` shows the pinned fingerprints
(`hostKeyFingerprints`): compare them with `ssh-keygen -lf
/etc/ssh/ssh_host_ed25519_key.pub` on the host. If the host is reinstalled,
delete that file to accept the new key.

**Other per-host files** under the data directory: the master's socket
`<dataDir>/s/<id>.sock` (or under the system temp dir when that path would be too
long) and its log `<id>.sock.log`.

Check the host once the file is saved — in the UI, **Settings ▸ HOSTS ▸ CHECK
NOW** on the host's card, or:

```sh
curl -s -X POST -H "X-Auth-Token: $TOKEN" http://127.0.0.1:8787/exec-hosts/agent-host/check
```

The answer is the host's view: `health.state` (`ok`, `degraded`, `down`, or
`unknown` before the first check), `health.reason`, and `health.details` (CLI
paths and versions, both mount directions, both tunnels, trust seed, gemini
OAuth). `GET /exec-hosts` lists every host with the same view plus
`liveAgents` / `maxAgents`.

**Settings ▸ HOSTS** in the UI shows the same thing, one card per host
(read-only — hosts are declared in the file, not in the UI): the health chip
(`OK`, `DEGRADED`, `DOWN`, `NOT CHECKED` for `unknown`, `DISABLED`, plus
`STALE` when the last full check is older than 60 s) and its reason, `TARGET`,
`AGENTS` (live / cap), `LAST CHECK` (age and latency), `MOUNT` (→ `hostRoot`),
`HOST KEY` (pinned fingerprints), `BINARIES` (version per CLI, or "not on
PATH"), `LINKS` (mount both ways, the `mcp` and `hook` tunnels' HTTP status,
trust seed), the issues list, and **CHECK NOW**. An invalid file shows its
`fileError` at the top. The section is hidden on an instance with no
user-defined host.

---

## 7. Using it

### 7.1 Choosing a host

A session's host is resolved like its provider:
**session > team > role > built-in**, then stored on the session — a resume always
goes back to the same host. A team stores the host it was **created** on: editing
its role's default host later only affects new teams.

| Where | Field |
|---|---|
| Team creation, `POST /orchestrators` | `defaults.execHost` — the team default for its lead and workers |
| Add a worker, `POST /orchestrators/:id/workers` | `execHost` — this worker only (omitted: team > role > built-in) |
| Role create / edit, `/roles` | `defaultExecHost` |
| Lead's MCP tool `team.spawn_worker` | `exec_host` (omitted: the lead's own host) |

In the UI (every host control is hidden on an instance with no user-defined
host):

- a **HOST** selector sits next to PROVIDER in the New Team dialog, the add-worker
  dialog, the role dialog and the Roles page. Its first entry inherits (the
  role's default, else the built-in host); a host that cannot take an agent
  stays listed with why (`unchecked`, `degraded`, `down`, `full`), only a
  disabled one cannot be picked. The provider list is then probed on that host;
- the New Team dialog and roles also carry **SPAWN HOSTS**, the allow-list of
  §7.2, as toggle chips (a team's first chip, **role's**, inherits the role's
  list);
- an agent not on the built-in host carries a **⇄ host** badge on its map node
  and in its header (desktop and mobile);
- a team's **CONFIG** tab has an **EXEC HOSTS** block: the agent's host, the
  team's host and its SPAWN HOSTS, editable (EDIT / SAVE) while the team is
  live.
- in the New Team dialog, the CWD field's hint switches to the host's workspace
  when a remote HOST is picked.

A team on a remote host has its lead's `cwd` under that host's workspace: give
it relative to `workspace/` (`my-repo`), or as the host sees it
(`/srv/swarm-exec/workspace/my-repo`). The directory must already exist.

All sessions of a team must see the same tree; a session whose directory is not
on its host is refused at spawn with `CWD_NOT_ON_HOST`:

- a worker on a remote host cannot use a tree on the built-in host;
- a worker on the built-in host cannot use a remote host's tree unless that
  host's mount sits inside the server's workspace — never a worker editing over
  NFS a tree the server merely mounts;
- a **mixed team** — a lead on the built-in host, workers on `agent-host` —
  therefore needs the export mounted under the server's workspace (§5.2, §5.3)
  and the lead's `cwd` under that mount (`.exec-hosts/agent-host/workspace/my-repo`).
  Its workers then inherit the lead's tree on either machine. With the plain
  §5.2 layout, a built-in lead can still give a remote worker its own tree by
  passing an explicit `cwd` in the host's workspace, but the two do not share
  files.

Workers added from the UI or `POST /orchestrators/:id/workers` always take the
lead's `cwd`, so the same rule decides which hosts they can use.

An unknown, disabled or unusable host is always an **error**, never a silent
fallback to the built-in host.

### 7.2 What a lead may spawn

A lead may give its workers its **own** host, or a host on its team's
allow-list, else its role's:

- team: `defaults.execHostAllow` at creation, or
  `PATCH /orchestrators/:id` with `{"execHostAllow": ["agent-host"]}`
  (`null` clears it, falling back to the role's; `[]` means "own host only",
  ignoring the role);
- role: `execHostAllow`.

In the UI: the SPAWN HOSTS chips of the New Team dialog and of roles, and
EDIT in the EXEC HOSTS block of a live team's CONFIG tab (**role's** = `null`;
no chip selected = `[]`).

Ids are checked when you set them (unknown id → 400 `UNKNOWN_EXEC_HOST`); the
role's list is read live. Anything else is refused to the lead with
`PERMISSION_DENIED`, which names the hosts it may use. You, through the API or
UI, are not bound by the list.

The lead learns its options from `team.whoami()`: `exec_host` (where it runs)
and `spawnable_exec_hosts` (its own host first, then the allowed ones, each with
its health and `max_agents`). Its instructions tell it to look there before
passing `exec_host`. `team.spawn_worker` failures carry the same codes as the
REST API (`HOST_UNAVAILABLE` and `HOST_AT_CAPACITY` may clear later;
`INVALID_EXEC_HOST` and `CWD_NOT_ON_HOST` will not).

### 7.3 Providers per host

Availability is computed **per host**: a CLI installed on the server says
nothing about `agent-host`. `GET /providers?execHost=agent-host` (and the UI's
provider selector once a host is chosen) answers for that host: a CLI not found
under `bash -lc` there is unavailable; codex models come from that host's CLI
cache, and so does a codex agent's default model there (what the account logged
in on that host accepts); opencode and kilo are always unavailable on a remote host. Install a CLI on the
host and it is picked up at the next host check (within 60 s, or at once with
`POST /exec-hosts/:id/check`).

### 7.4 Work on the host, not through the mount

The mount is how the server and the host share per-session files; it is not a
fast way to work on the trees. Measured during development (one host over a VPN):

| Workload | Local | Through the mount (cold / warm) |
|---|---|---|
| `git status`, small repo (736 files) | ≤ 0.06 s | 0.96 s / 0.12 s |
| `find`, 15.6k-file tree | 0.06 s | 11.0 s / 3.1 s |
| `git status`, same tree | 0.24 s | 13.6 s / 1.2 s |
| `git clone`, small repo | 0.29 s | 56 s |

So: **clone, install dependencies and build on the host**, as `swarm-agent`, in
`/srv/swarm-exec/workspace/` — the agents do exactly that, at local speed.
Server-side views of those trees (IDE, git views) work but are slow on large
repositories. **Codegraph is disabled** for any tree under a host mount.

### 7.5 Capacity

`maxAgents` caps the **new** sessions on a host across the whole instance; a
spawn beyond it gets `HOST_AT_CAPACITY` (409). Resumed sessions (boot, restart,
link loss) keep the slot they had — and a session **waiting** to be resumed
(lost link, or a worker whose host was down at boot) still counts, so new spawns
cannot take its slot meanwhile. The instance's usual team and worker caps apply
on top.

### 7.6 When the link drops

- The server notices a dead link within ~45 s. The host goes `down`
  (`transport-lost`) and its sessions become `interrupted` (`transport-lost`) —
  not "crashed". An agent that really crashed while the connection is healthy
  is told apart and handled as an ordinary failure.
- Every lost session is resumed **in place** (same id, same transcript) once the
  host answers again, with a backoff of 2 s up to 60 s between attempts. Before
  each resume the server kills, on the host, whatever survived of the old
  session — the CLI and every subprocess it started — so two agents never share
  a tree.
- After **30 minutes** without success it gives up: the session stays
  `interrupted` (`transport-lost-abandoned`), and a lead that gives up stops its
  team. Restart the team once the host is back.

### 7.7 At boot

Sessions whose host is not ready when the server starts are **never moved**
elsewhere. Their rows are marked `interrupted` / `host-unavailable` with the
reason. Workers are resumed in place as soon as their host answers (same
backoff and 30-minute limit, then `host-unavailable-abandoned`). A **lead** whose
host was down at boot is not retried: the team stays `interrupted`, and you
restart it once the host is back.

### 7.8 Stopping

Stopping a session on a host (KILL, removing a worker, stopping or deleting the
team) ends its SSH client, which hangs up the agent's terminal on the host. A
CLI that ignores that (and SIGTERM) would keep running there, so about 5 s after
the session has exited the server also runs the orphan kill for it on the host
(SIGTERM, then SIGKILL 3 s later, on every process carrying that session's
marker). It runs in the background — the stop itself never waits for it — and
is skipped (logged as `stop.orphan_kill_skipped`) when the host is not usable at
that moment.

---

## 8. Troubleshooting

Start with `POST /exec-hosts/<id>/check` and read `health.reason` and
`health.details.issues`. The master's own SSH errors are in
`<dataDir>/s/<id>.sock.log`.

| Reason / error | Cause | Fix |
|---|---|---|
| `mount-unsafe: nothing is mounted at <mount>` | The export is not mounted where `mount` says — or not visible in the container. | Mount it (§5.1); under Docker check the bind and its `rslave` propagation (§5.2). |
| `mount-unsafe: <path> is mounted without <options>` (e.g. `without nodev,nosuid`) | Mandatory mount options are missing — every missing one is listed. | Add `nosymfollow,nodev,nosuid` to the fstab line, `umount` + `mount`, then check again. Under Docker, check the option inside the container too. |
| `mount-unsafe: <path> is not a real directory` | A top-level entry of the export (`workspace`, `runtime`, `runtime/…`) is a symlink or a file. | Replace it with a real directory on the host. |
| `mount-unavailable: …` | The server could not write or read through the mount in time (stalled export, permissions), or could not write the trust seed. | Check the VPN and `nfs-server` on the host, the export line, and that `/srv/swarm-exec` belongs to the account in `anonuid`. |
| `mount-mismatch: …` | The server and the host do not see the same directory. | `mount` and `hostRoot` must name the same tree: compare the export path with `hostRoot`. |
| `runtime-unwritable: …` | The agent account cannot write `<hostRoot>/runtime`. | `chown -R swarm-agent: /srv/swarm-exec/runtime`. |
| `auth: Permission denied …` | Key not authorised, wrong user in `target`, or `keyPath` unreadable by the server process. | Check `authorized_keys`, the target, and the key's owner and mode inside the container. |
| `auth: Host key verification failed` | The host's SSH key changed since it was pinned. | If expected (reinstall), delete `<dataDir>/ssh/known_hosts.<id>`; otherwise investigate. |
| `unreachable: …` | No SSH connection (VPN down, wrong address or port), or the check script did not complete. | `ssh -i <key> swarm-agent@100.x.y.z true` from the server (from inside the container under Docker). |
| `tunnel-down: port in use` | The host still holds the tunnels' ports: an old connection after a network drop, or another instance using the same ports. | Normally clears within ~80 s with the sshd keepalive (§4.4) — check it is set. Otherwise set distinct `remotePorts`, or find the holder with `ss -ltnp` on the host. |
| `tunnel-down: no answer on the mcp and/or hook forward` | The connection is up but a tunnel does not answer. | Check that `AllowTcpForwarding` allows remote forwarding for the account, then check again. |
| `tunnel-down: master exited` | The SSH master died (network, sshd restart). | Automatic: the next spawn or check re-creates it. |
| `transport-lost` | The link dropped while agents were running. | Automatic resume (§7.6). If it does not come back, fix the link and check. |
| `curl not found on the host` (degraded) | No `curl` on the host. | Install it: without it the agents' hooks never reach the server. |
| `no provider CLI found on the host (bash -lc)` (degraded) | No CLI on the login-shell `PATH`. | §4.2; test with `sudo -iu swarm-agent bash -lc 'command -v claude'`. |
| `` `<cli>` is not on PATH on exec host '<id>' `` | That CLI is missing there, or only on an interactive shell's `PATH`. | Install it, or move its `PATH` line to `~/.profile`; then check again. |
| `no ~/.claude.json on the host` (degraded) | The claude account was never run there. | Run `claude` once as `swarm-agent`. |
| 503 `HOST_UNAVAILABLE` | The host's health is `down`; the reason is in the body. A host found down less than 10 s ago fails at once. | Fix the reason above, then check again. |
| 409 `HOST_AT_CAPACITY` | `maxAgents` live sessions already run there. | Wait, stop some, or raise `maxAgents`. |
| 409 `PROVIDER_UNAVAILABLE` (MCP: `PROVIDER_UNAVAILABLE: …`) | That CLI is not available on that host (`unavailableReason` says why). | §7.3. opencode, kilo: run that team on the built-in host. |
| 400 `INVALID_EXEC_HOST` | Unknown or disabled host, or opencode / kilo on a remote host. | Check the id in `GET /exec-hosts`, `enabled`, and `fileError`. |
| `cwd … is not under workspace of exec host '<id>'` | The team's or worker's directory is not inside that host's `workspace/`, or does not exist. | Create it on the host under `/srv/swarm-exec/workspace/` and pass it relative to that. |
| 400 `CWD_NOT_ON_HOST` | The session's directory (often inherited from the lead) is not on the host it would run on. | §7.1: mount the export under the server's workspace for a mixed team, or give the worker a `cwd` on its host. |
| `PERMISSION_DENIED` from `team.spawn_worker` | The lead asked for a host outside its own and its allow-list. | §7.2. |
| `fileError` in `GET /exec-hosts` | `exec-hosts.json` is invalid; the last valid version is still in use. | The message names each field at fault (§6). |
| claude stops on a theme / onboarding screen | The trust seed was not written (look for `mount-unavailable`). swarm-os normally marks onboarding as done. | Fix the mount, check again, restart the session. |
| claude runs but no transcript appears | The account's `~/.claude` is not where swarm-os thinks (`home` or `dirs.claude` wrong), so the per-session links dangle. The host check creates the missing shared directories under the configured path. | Fix `home` / `dirs.claude`, check again. |
| "Control socket … already exists, disabling multiplexing" in the master log | A stale socket from a killed master. | swarm-os removes it itself after a failed liveness check; if it persists, stop the instance and delete `<dataDir>/s/<id>.sock`. |

---

## 9. Removing a host

1. Set `"enabled": false` on the host: new sessions there are refused.
2. Stop or move away the teams that use it, until `GET /exec-hosts` shows
   `liveAgents: 0`. Clear it from roles (`defaultExecHost`) and allow-lists
   (`execHostAllow`). Sessions left on it can no longer be resumed once it is
   gone.
3. Copy anything you want to keep out of `/srv/swarm-exec/workspace/`.
4. Remove the entry from `exec-hosts.json`. No restart is needed: at the next
   re-read of the file the server closes the host's SSH connection (and its two
   tunnels) once no session uses it any more. Setting `"enabled": false` does
   the same.
5. On the server: delete `<dataDir>/ssh/known_hosts.<id>` and
   `<dataDir>/s/<id>.sock*`, remove the compose bind if it was the last host,
   `umount` the export, remove its fstab line, delete the key.
6. On the host: remove the key from `authorized_keys`, the line from
   `/etc/exports` (`exportfs -ra`; stop `nfs-server` if nothing else uses it),
   the `Match User` block, and the account (`userdel -r swarm-agent`) if it served
   nothing else.

See also: [install.en.md](install.en.md) · [usage.en.md](usage.en.md) ·
[SECURITY.md](../../SECURITY.md).
