import { describe, it, expect } from 'vitest';
import {
  buildWindowsAgentLauncher,
  buildWindowsLinkPrelude,
  buildWindowsProcessScript,
  buildWindowsReadFileScript,
  encodePowerShell,
  isWindowsHostPath,
  normalizeHostPath,
  powershellEncodedCommand,
  powershellFileCommand,
  psLiteral,
  windowsCommandLine,
  windowsQuoteArg,
} from './host-shell.js';

/**
 * Reference splitter: the rules `CommandLineToArgvW` / the MSVC runtime apply
 * to a command-line TAIL (no program name). `windowsQuoteArg` must round-trip
 * through it — that is the whole contract, since the agent's prompt ends up
 * as `ProcessStartInfo.Arguments` on the host.
 */
function splitWindowsArgs(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i += 1;
    if (i >= line.length) break;
    let cur = '';
    let inQuotes = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === '\\') {
        let n = 0;
        while (line[i] === '\\') {
          n += 1;
          i += 1;
        }
        if (line[i] === '"') {
          // 2n backslashes + quote → n backslashes, the quote is a delimiter;
          // 2n+1 → n backslashes and a literal quote.
          cur += '\\'.repeat(Math.floor(n / 2));
          if (n % 2 === 1) {
            cur += '"';
            i += 1;
          }
        } else {
          cur += '\\'.repeat(n);
        }
        continue;
      }
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      if (!inQuotes && (ch === ' ' || ch === '\t')) break;
      cur += ch;
      i += 1;
    }
    out.push(cur);
  }
  return out;
}

/** Decode a `powershell.exe … -EncodedCommand <b64>` remote command. */
function decodeEncoded(cmd: string): string {
  const b64 = cmd.split(' -EncodedCommand ')[1]!;
  return Buffer.from(b64, 'base64').toString('utf16le');
}

describe('isWindowsHostPath', () => {
  it.each([
    ['C:/Users/me', true],
    ['c:\\Users\\me', true],
    ['D:', true],
    ['/home/me', false],
    ['relative/C:/x', false],
    ['\\\\server\\share', false],
  ])('%s → %s', (p, expected) => {
    expect(isWindowsHostPath(p)).toBe(expected);
  });
});

describe('normalizeHostPath', () => {
  it('keeps the historical path.resolve behaviour for posix', () => {
    expect(normalizeHostPath('/home/me/../me/.claude/', 'posix')).toBe('/home/me/.claude');
  });

  it('never resolves a Windows path against the container cwd', () => {
    expect(normalizeHostPath('C:/Users/me/.claude', 'windows')).toBe('C:/Users/me/.claude');
  });

  it('normalises separators, drive case, dot segments and the trailing slash', () => {
    expect(normalizeHostPath('c:\\Users\\me\\x\\..\\.claude\\', 'windows')).toBe(
      'C:/Users/me/.claude',
    );
  });

  it('keeps a drive root intact', () => {
    expect(normalizeHostPath('C:\\', 'windows')).toBe('C:/');
  });
});

describe('psLiteral', () => {
  it('doubles single quotes and leaves $ and backticks inert', () => {
    expect(psLiteral("it's $HOME `n")).toBe("'it''s $HOME `n'");
  });

  it('doubles the typographic quotes PowerShell also treats as quotes', () => {
    expect(psLiteral('l’heure ‘x’ ‚y‛')).toBe("'l’’heure ‘‘x’’ ‚‚y‛‛'");
  });
});

describe('windowsQuoteArg / windowsCommandLine', () => {
  it('leaves a plain token untouched', () => {
    expect(windowsQuoteArg('--model')).toBe('--model');
    expect(windowsQuoteArg('C:\\path\\x')).toBe('C:\\path\\x');
  });

  it('quotes the empty string', () => {
    expect(windowsQuoteArg('')).toBe('""');
  });

  it.each([
    'two words',
    'say "hi"',
    'trailing backslash\\',
    'C:\\dir with space\\',
    'a\\\\"b',
    '\\"\\\\"',
    'multi\nline\tprompt',
    `mixed 'single' "double" \\ % ^ & | < > ’ é 日本`,
    '"',
    '\\',
  ])('round-trips %j through CommandLineToArgvW rules', (arg) => {
    expect(splitWindowsArgs(windowsQuoteArg(arg))).toEqual([arg]);
  });

  it('round-trips a whole argv, empties included', () => {
    const argv = ['--append-system-prompt-file', 'C:/a b/x.md', '', '--', 'He said "go" \\'];
    expect(splitWindowsArgs(windowsCommandLine(argv))).toEqual(argv);
  });
});

describe('powershell invocations', () => {
  it('encodes the script as base64 UTF-16LE', () => {
    expect(Buffer.from(encodePowerShell('exit 3'), 'base64').toString('utf16le')).toBe('exit 3');
  });

  it('runs an inline script without a profile and without prompts', () => {
    const cmd = powershellEncodedCommand('exit 0');
    expect(cmd).toMatch(
      /^powershell\.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand /,
    );
    expect(decodeEncoded(cmd)).toBe('exit 0');
  });

  it('runs a script file by its quoted host path', () => {
    expect(powershellFileCommand('C:/Users/me/a b/launch.ps1')).toBe(
      'powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:/Users/me/a b/launch.ps1"',
    );
  });

  it('refuses a path that would break out of its quotes', () => {
    expect(() => powershellFileCommand('C:/x"y.ps1')).toThrow(/double quote/);
  });
});

describe('buildWindowsProcessScript', () => {
  it('passes the argv as a pre-quoted command line, never through PowerShell argument passing', () => {
    const script = buildWindowsProcessScript({ argv: ['claude', '-p', 'say "hi"'] });
    expect(script).toContain("$swarmProgram = 'claude'");
    expect(script).toContain(`$swarmArgs = '-p "say \\"hi\\""'`);
    expect(script).toContain('$swarmPsi.UseShellExecute = $false');
    expect(script).not.toMatch(/& \$swarmExe/);
  });

  it('exits 127 when the program does not resolve, like a POSIX shell', () => {
    expect(buildWindowsProcessScript({ argv: ['x'] })).toMatch(/exit 127/);
  });

  it('sets cwd and env, quoting values as literals', () => {
    const script = buildWindowsProcessScript({
      argv: ['x'],
      cwd: "C:/it's here",
      env: { CLAUDE_CONFIG_DIR: 'C:/d', K2: "v'q" },
    });
    expect(script).toContain("$swarmPsi.WorkingDirectory = 'C:/it''s here'");
    expect(script).toContain(
      "[System.Environment]::SetEnvironmentVariable('CLAUDE_CONFIG_DIR', 'C:/d', 'Process')",
    );
    expect(script).toContain(
      "[System.Environment]::SetEnvironmentVariable('K2', 'v''q', 'Process')",
    );
  });

  it('rejects an env name the host could not take', () => {
    expect(() => buildWindowsProcessScript({ argv: ['x'], env: { 'A-B': '1' } })).toThrow(
      /invalid environment/,
    );
  });

  it('bounds the run on the host and kills the whole tree on timeout (exit 124)', () => {
    const script = buildWindowsProcessScript({ argv: ['x'], timeoutMs: 4500 });
    expect(script).toContain('WaitForExit(4500)');
    expect(script).toContain('taskkill /T /F /PID');
    expect(script).toContain('exit 124');
  });

  it('has no host-side bound without a timeout', () => {
    expect(buildWindowsProcessScript({ argv: ['x'] })).not.toContain('taskkill');
  });

  it('keeps the progress stream off stderr', () => {
    expect(buildWindowsProcessScript({ argv: ['x'] })).toContain(
      "$ProgressPreference = 'SilentlyContinue'",
    );
  });

  it('refuses an empty argv', () => {
    expect(() => buildWindowsProcessScript({ argv: [] })).toThrow(/non-empty/);
  });
});

describe('buildWindowsAgentLauncher', () => {
  it('creates the shared-state links on the host, then starts the agent with env + secrets', () => {
    const script = buildWindowsAgentLauncher({
      remoteCwd: 'C:/work/proj',
      remoteEnv: { CLAUDE_CONFIG_DIR: 'C:/data/s1' },
      secretEnv: { API_KEY: 's3cr3t' },
      remoteCommand: 'claude',
      args: ['--model', 'm'],
      linkManifest: 'C:/data/s1/.swarm-os-links.json',
    });
    const linkAt = script.indexOf('mklink');
    const startAt = script.indexOf('[System.Diagnostics.Process]::Start');
    expect(linkAt).toBeGreaterThan(0);
    expect(startAt).toBeGreaterThan(linkAt);
    expect(script).toContain("$swarmManifest = 'C:/data/s1/.swarm-os-links.json'");
    expect(script).toContain("'API_KEY', 's3cr3t'");
    expect(script).toContain("$swarmPsi.WorkingDirectory = 'C:/work/proj'");
    // The agent runs until the session ends it: no host-side bound.
    expect(script).not.toMatch(/WaitForExit\(\d/);
  });

  it('has no link step without a manifest', () => {
    const script = buildWindowsAgentLauncher({
      remoteCwd: 'C:/w',
      remoteCommand: 'claude',
      args: [],
    });
    expect(script).not.toContain('mklink');
  });
});

describe('buildWindowsLinkPrelude', () => {
  it('unlinks a stale entry non-recursively and skips missing targets', () => {
    const script = buildWindowsLinkPrelude('C:/d/.swarm-os-links.json').join('\n');
    expect(script).toContain('[System.IO.Directory]::Delete($swarmAt, $false)');
    expect(script).toContain('if (-not (Test-Path -LiteralPath $swarmTo)) { continue }');
    expect(script).not.toMatch(/Remove-Item/);
  });
});

describe('buildWindowsReadFileScript', () => {
  it('copies raw bytes to stdout and exits 3 on a missing file', () => {
    const s = buildWindowsReadFileScript('C:/t.jsonl');
    expect(s).toContain("$swarmFile = 'C:/t.jsonl'");
    expect(s).toContain('exit 3');
    expect(s).toContain('[Console]::OpenStandardOutput()');
    expect(s).toContain("'Open', 'Read', 'ReadWrite'");
  });

  it('tail mode starts maxBytes before the end', () => {
    expect(buildWindowsReadFileScript('C:/t', { tailBytes: 4096 })).toContain('$swarmLen - 4096');
  });

  it('range mode prints the size line first, then the slice', () => {
    const s = buildWindowsReadFileScript('C:/t', { offset: 10, maxBytes: 20, withSize: true });
    expect(s).toContain('[int64]10');
    expect(s).toContain('[int64]20');
    expect(s.indexOf('$swarmHead')).toBeLessThan(s.indexOf('$swarmIn.Position'));
  });
});
