/**
 * `host-shell` — everything the ssh transport needs to know about the HOST's
 * operating system, in one place.
 *
 * Under `SWARM_OS_AGENT_TRANSPORT=ssh` every agent, probe and plugin host-exec
 * runs on the host, reached with `ssh <target> -- <one command string>`. What
 * that string must look like depends on who parses it on the other side:
 *
 *   - `posix`   (Linux, macOS, WSL): the login shell. The historical shape,
 *     `bash -lc '<…>'`, is built where it always was (`agent-process.ts`,
 *     `ssh-exec.ts`) and is NOT touched by this module.
 *   - `windows` (Win32-OpenSSH): `cmd.exe /c <string>` by default, or
 *     PowerShell when the operator changed `DefaultShell`. Neither is bash, so
 *     the command becomes `powershell.exe … -EncodedCommand <base64>` (or
 *     `-File <host path>` when too long for cmd.exe's 8191-char line), which
 *     both default shells run identically.
 *
 * Why a PowerShell script that starts the program through
 * `System.Diagnostics.ProcessStartInfo` rather than `& prog @args`: Windows
 * PowerShell 5.1 — the only PowerShell guaranteed to be on a Windows host —
 * mangles native arguments that contain double quotes, and an agent's prompt
 * is full of them. Building the command line HERE, with the documented
 * `CommandLineToArgvW` quoting rules (`windowsCommandLine`), and handing it to
 * `ProcessStartInfo.Arguments` verbatim side-steps PowerShell's argument
 * passing entirely. With no stdio redirection the child inherits the
 * launcher's console / pipes, so a PTY session stays interactive and a piped
 * exec streams its bytes untouched.
 *
 * Host paths on a Windows host are kept in their forward-slash form
 * (`C:/Users/me/.claude`): Windows APIs, PowerShell and Claude Code all accept
 * it, the container-side translation (`path-translate.ts`) can keep splicing
 * POSIX suffixes onto it, and it is the form Claude Code uses for its
 * `.claude.json#projects` keys.
 */

import * as path from 'node:path';

/** Operating system of the machine the ssh transport lands on. */
export type HostOs = 'posix' | 'windows';

export const HOST_OS_VALUES: readonly HostOs[] = ['posix', 'windows'];

/**
 * cmd.exe refuses a command line longer than 8191 characters, and that is the
 * line Win32-OpenSSH hands it. Leave headroom for `cmd /c` itself.
 */
export const WINDOWS_REMOTE_COMMAND_MAX = 8000;

/**
 * Name of the per-session manifest that replaces container-made symlinks on a
 * Windows host (see `linkSharedState` and `buildWindowsLinkPrelude`).
 */
export const WINDOWS_LINK_MANIFEST = '.swarm-os-links.json';

/** One entry of the link manifest: `<configDir>/<name>` → `<target>`. */
export interface WindowsLinkEntry {
  name: string;
  target: string;
}

/** `C:/…`, `C:\…`, `c:` — a drive-letter path, i.e. a Windows host path. */
export function isWindowsHostPath(p: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(p);
}

/**
 * Normalise a host-side path from the environment.
 *
 * `posix`: `path.resolve`, exactly as before this module existed.
 * `windows`: `path.win32.normalize` (collapses `..`, duplicate separators),
 * then forward slashes, upper-case drive letter and no trailing slash — the
 * shape every caller can splice a `/suffix` onto. Never `path.resolve`: inside
 * the Linux container that would read `C:/x` as RELATIVE and turn it into
 * `/home/node/app/C:/x`.
 */
export function normalizeHostPath(raw: string, hostOs: HostOs): string {
  if (hostOs === 'posix') return path.resolve(raw);
  let p = path.win32.normalize(raw).replace(/\\/g, '/');
  if (/^[a-z]:/.test(p)) p = p[0]!.toUpperCase() + p.slice(1);
  if (p.length > 3 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** Forward slashes → backslashes, for the few Windows tools that insist (`mklink`). */
export function toBackslashes(p: string): string {
  return p.replace(/\//g, '\\');
}

/**
 * A PowerShell single-quoted literal. Inside `'…'` nothing is interpolated; the
 * only escape is a doubled quote. PowerShell also treats the typographic quotes
 * U+2018/U+2019/U+201A/U+201B as single quotes, so they are doubled too —
 * otherwise a prompt containing `’` would close the literal.
 */
export function psLiteral(s: string): string {
  return `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)}'`;
}

/** A PowerShell array literal of string literals: `@('a','b')`. */
export function psArray(items: readonly string[]): string {
  return `@(${items.map(psLiteral).join(',')})`;
}

/**
 * Quote one argument for a Windows command line, following the rules
 * `CommandLineToArgvW` and the MSVC runtime use to split it back:
 *   - no whitespace and no `"` → verbatim;
 *   - otherwise wrap in `"…"`; a `"` becomes `\"`, and any run of backslashes
 *     that precedes a `"` (or the closing quote) is doubled.
 */
export function windowsQuoteArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

/** A whole Windows command-line tail (the part after the program). */
export function windowsCommandLine(args: readonly string[]): string {
  return args.map(windowsQuoteArg).join(' ');
}

/** `-EncodedCommand` payload: base64 of the UTF-16LE script. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const POWERSHELL_FLAGS = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass';

/** Remote command that runs `script` inline. May exceed `WINDOWS_REMOTE_COMMAND_MAX`. */
export function powershellEncodedCommand(script: string): string {
  return `powershell.exe ${POWERSHELL_FLAGS} -EncodedCommand ${encodePowerShell(script)}`;
}

/** Remote command that runs a script FILE (host path). Short whatever the script's size. */
export function powershellFileCommand(hostScriptPath: string): string {
  if (hostScriptPath.includes('"')) {
    throw new Error(`host script path contains a double quote: ${hostScriptPath}`);
  }
  return `powershell.exe ${POWERSHELL_FLAGS} -File "${hostScriptPath}"`;
}

/**
 * Common head of every Windows script: fail fast, keep PowerShell's progress
 * stream (which it serialises as CLIXML onto a redirected stderr) quiet, and
 * read/write UTF-8.
 */
const PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
].join('\n');

/**
 * Resolve `$swarmProgram` on the host PATH and fill `$swarmPsi` (a
 * `ProcessStartInfo`) so that it runs it with `$swarmArgs` (an already-quoted
 * command-line tail). `.cmd`/`.bat` shims (npm-installed CLIs) go through
 * `cmd.exe /d /s /c`, `.ps1` through PowerShell. Exit 127 — the POSIX "command
 * not found" code callers already understand — when nothing resolves.
 */
const RESOLVE_PROGRAM = `
$swarmCmd = Get-Command -Name $swarmProgram -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $swarmCmd) { [Console]::Error.WriteLine("swarm-os: command not found on the host PATH: $swarmProgram"); exit 127 }
$swarmExe = $swarmCmd.Source
$swarmExt = [System.IO.Path]::GetExtension($swarmExe).ToLowerInvariant()
$swarmPsi = New-Object System.Diagnostics.ProcessStartInfo
$swarmPsi.UseShellExecute = $false
if ($swarmExt -eq '.cmd' -or $swarmExt -eq '.bat') {
  $swarmPsi.FileName = $env:ComSpec
  $swarmPsi.Arguments = '/d /s /c ""' + $swarmExe + '" ' + $swarmArgs + '"'
} elseif ($swarmExt -eq '.ps1') {
  $swarmPsi.FileName = (Get-Command powershell.exe).Source
  $swarmPsi.Arguments = '${POWERSHELL_FLAGS} -File "' + $swarmExe + '" ' + $swarmArgs
} else {
  $swarmPsi.FileName = $swarmExe
  $swarmPsi.Arguments = $swarmArgs
}
`.trim();

function envAssignments(env: Record<string, string> | undefined): string[] {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`invalid environment variable name for a Windows host: ${k}`);
    }
    lines.push(
      `[System.Environment]::SetEnvironmentVariable(${psLiteral(k)}, ${psLiteral(v)}, 'Process')`,
    );
  }
  return lines;
}

export interface WindowsProcessScriptOptions {
  /** Program + args; element 0 is resolved on the host PATH. Non-empty. */
  argv: readonly string[];
  /** Host-native working directory. */
  cwd?: string | undefined;
  /** Environment for the child (inherited by it from the launcher). */
  env?: Record<string, string> | undefined;
  /**
   * Wall-clock bound enforced ON THE HOST: past it the whole process TREE is
   * killed (`taskkill /T /F`) and the script exits 124, `timeout(1)`'s code.
   * The Windows twin of the `timeout --kill-after` wrapper of the POSIX path.
   */
  timeoutMs?: number | undefined;
  /** Extra statements run after the prelude, before the program starts. */
  before?: readonly string[] | undefined;
}

/**
 * Script that runs one program with inherited stdio and exits with its code.
 * Used for both the agent PTY (no timeout: the session decides when it ends)
 * and one-shot host execs.
 */
export function buildWindowsProcessScript(opts: WindowsProcessScriptOptions): string {
  if (opts.argv.length === 0) throw new Error('argv must be non-empty');
  const [program, ...args] = opts.argv;
  const lines: string[] = [PRELUDE, ...(opts.before ?? []), ...envAssignments(opts.env)];
  lines.push(`$swarmProgram = ${psLiteral(program!)}`);
  lines.push(`$swarmArgs = ${psLiteral(windowsCommandLine(args))}`);
  lines.push(RESOLVE_PROGRAM);
  if (opts.cwd !== undefined) {
    lines.push(`$swarmPsi.WorkingDirectory = ${psLiteral(opts.cwd)}`);
  }
  lines.push('$swarmProc = [System.Diagnostics.Process]::Start($swarmPsi)');
  if (opts.timeoutMs !== undefined) {
    const ms = Math.max(1, Math.ceil(opts.timeoutMs));
    // taskkill runs inside cmd with its output sent to nul: Windows PowerShell
    // turns a native program's stderr into a terminating error under
    // `$ErrorActionPreference = 'Stop'`, and its SUCCESS line would land in
    // the captured stdout.
    lines.push(
      `if (-not $swarmProc.WaitForExit(${ms})) {`,
      '  & cmd.exe /d /c "taskkill /T /F /PID $($swarmProc.Id) >nul 2>&1"',
      '  exit 124',
      '}',
    );
  }
  lines.push('$swarmProc.WaitForExit()', 'exit $swarmProc.ExitCode');
  return `${lines.join('\n')}\n`;
}

/**
 * Statements that (re)create the symlinks listed in a per-session manifest.
 *
 * The container cannot make them: a link it writes on a Docker Desktop bind
 * mount is a WSL-style reparse point that native Windows programs do not
 * follow, so `claude.exe` would boot with no credentials and die on its first
 * turn with nothing visible at spawn. The HOST makes them instead, right
 * before the agent starts, with `mklink` — which honours Developer Mode, where
 * PowerShell 5.1's `New-Item -ItemType SymbolicLink` still demands elevation.
 *
 * Missing targets are skipped (the POSIX transport's `existsCheck: false`
 * semantics: the CLI ignores what is not there). An existing entry at the link
 * path is removed first — non-recursively, so a stale DIRECTORY link is
 * unlinked without ever touching what it points at. A link that cannot be made
 * is reported on stderr and does not stop the agent.
 */
export function buildWindowsLinkPrelude(hostManifestPath: string): string[] {
  return [
    `$swarmManifest = ${psLiteral(hostManifestPath)}`,
    'if (Test-Path -LiteralPath $swarmManifest -PathType Leaf) {',
    '  $swarmCfgDir = Split-Path -Parent $swarmManifest',
    '  $swarmLinks = (Get-Content -LiteralPath $swarmManifest -Raw -Encoding UTF8 | ConvertFrom-Json).links',
    '  foreach ($swarmLink in $swarmLinks) {',
    "    $swarmAt = (Join-Path $swarmCfgDir $swarmLink.name).Replace('/', '\\')",
    "    $swarmTo = ([string]$swarmLink.target).Replace('/', '\\')",
    '    if (-not (Test-Path -LiteralPath $swarmTo)) { continue }',
    '    $swarmOld = Get-Item -LiteralPath $swarmAt -Force -ErrorAction SilentlyContinue',
    '    if ($swarmOld) {',
    '      if ($swarmOld.PSIsContainer) { [System.IO.Directory]::Delete($swarmAt, $false) } else { [System.IO.File]::Delete($swarmAt) }',
    '    }',
    "    $swarmDirFlag = if (Test-Path -LiteralPath $swarmTo -PathType Container) { '/D ' } else { '' }",
    // `2>&1` INSIDE cmd: PowerShell only ever sees stdout (see the taskkill note).
    '    $swarmOut = & cmd.exe /d /c "mklink $swarmDirFlag`"$swarmAt`" `"$swarmTo`" 2>&1"',
    '    if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("swarm-os: cannot link $swarmAt -> $swarmTo : $swarmOut") }',
    '  }',
    '}',
  ];
}

/**
 * Windows host stand-in for `cat`, `tail -c N` and the `wc -c; tail -c +O |
 * head -c N` range read: copies raw BYTES of `file` to stdout, never through
 * PowerShell's text pipeline (which would re-encode them).
 *
 *   - `{}`                        → the whole file (`cat`);
 *   - `{ tailBytes }`             → its last `tailBytes` (`tail -c`);
 *   - `{ offset, maxBytes, withSize: true }` → `<size>\n` then at most
 *     `maxBytes` from `offset` (the `parseSshRange` format).
 *
 * Exits 3 when the file is missing (the range reader's `test -f … || exit 3`).
 * Opened with `ReadWrite` sharing: the agent keeps appending to it.
 */
export function buildWindowsReadFileScript(
  file: string,
  opts: { tailBytes?: number; offset?: number; maxBytes?: number; withSize?: boolean } = {},
): string {
  const lines = [
    `$swarmFile = ${psLiteral(file)}`,
    'if (-not (Test-Path -LiteralPath $swarmFile -PathType Leaf)) { exit 3 }',
    "$swarmIn = [System.IO.File]::Open($swarmFile, 'Open', 'Read', 'ReadWrite')",
    'try {',
    '  $swarmLen = $swarmIn.Length',
  ];
  if (opts.tailBytes !== undefined) {
    lines.push(`  $swarmStart = [Math]::Max([int64]0, $swarmLen - ${Math.floor(opts.tailBytes)})`);
    lines.push('  $swarmCount = $swarmLen - $swarmStart');
  } else if (opts.offset !== undefined || opts.maxBytes !== undefined) {
    lines.push(
      `  $swarmStart = [Math]::Min([int64]${Math.max(0, Math.floor(opts.offset ?? 0))}, $swarmLen)`,
    );
    lines.push(
      opts.maxBytes !== undefined
        ? `  $swarmCount = [Math]::Min([int64]${Math.floor(opts.maxBytes)}, $swarmLen - $swarmStart)`
        : '  $swarmCount = $swarmLen - $swarmStart',
    );
  } else {
    lines.push('  $swarmStart = [int64]0', '  $swarmCount = $swarmLen');
  }
  lines.push('  $swarmOut = [Console]::OpenStandardOutput()');
  if (opts.withSize) {
    lines.push(
      '  $swarmHead = [System.Text.Encoding]::ASCII.GetBytes("$swarmLen`n")',
      '  $swarmOut.Write($swarmHead, 0, $swarmHead.Length)',
    );
  }
  lines.push(
    '  $swarmIn.Position = $swarmStart',
    '  $swarmBuf = New-Object byte[] 65536',
    '  while ($swarmCount -gt 0) {',
    '    $swarmN = $swarmIn.Read($swarmBuf, 0, [int][Math]::Min([int64]$swarmBuf.Length, $swarmCount))',
    '    if ($swarmN -le 0) { break }',
    '    $swarmOut.Write($swarmBuf, 0, $swarmN)',
    '    $swarmCount -= $swarmN',
    '  }',
    '  $swarmOut.Flush()',
    '} finally { $swarmIn.Close() }',
    'exit 0',
  );
  return lines.join('\n');
}

export interface WindowsAgentLauncherOptions {
  remoteCwd: string;
  /** Non-secret env. */
  remoteEnv?: Record<string, string> | undefined;
  /**
   * Secret env. Safe here, unlike on the POSIX command line: the launcher is a
   * FILE readable by the agent's user only, and the host's process list shows
   * `powershell.exe … -File <path>`, never its contents.
   */
  secretEnv?: Record<string, string> | undefined;
  remoteCommand: string;
  args: readonly string[];
  /** Host path of the session's link manifest, when the session has a config dir. */
  linkManifest?: string | undefined;
}

/** The agent launcher written to `<session dir>/launch.ps1` for a Windows host. */
export function buildWindowsAgentLauncher(opts: WindowsAgentLauncherOptions): string {
  const before: string[] = [];
  if (opts.linkManifest) before.push(...buildWindowsLinkPrelude(opts.linkManifest));
  return buildWindowsProcessScript({
    argv: [opts.remoteCommand, ...opts.args],
    cwd: opts.remoteCwd,
    env: { ...(opts.remoteEnv ?? {}), ...(opts.secretEnv ?? {}) },
    before,
  });
}
