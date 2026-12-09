<#
swarm-os -- prepare a Windows machine to be the ssh transport's HOST.

Run ONCE, from an elevated PowerShell (install.ps1 offers to do it for you,
behind a UAC prompt):

    powershell -ExecutionPolicy Bypass -File scripts\windows-host-sshd.ps1 `
      -PublicKeyPath $HOME\.swarm-os\ssh\swarm-os-spawner.pub -User $env:USERNAME

What it does, and nothing else:
  1. installs the built-in OpenSSH Server capability when it is missing;
  2. sets the `sshd` service to start automatically, and starts it;
  3. makes sshd listen on the LOOPBACK only (127.0.0.1 / ::1). Docker
     Desktop delivers a container's connection to `host.docker.internal`
     from the host's own loopback, so nothing has to reach port 22 from the
     network: the firewall rule the capability creates is disabled;
  4. authorises the public key for -User. Win32-OpenSSH reads an
     ADMINISTRATOR's keys from %ProgramData%\ssh\administrators_authorized_keys
     (and ignores ~\.ssh\authorized_keys for them), which only Administrators
     and SYSTEM may be able to read -- so the key goes there, with that ACL,
     when -User is a local administrator, and to ~\.ssh\authorized_keys
     otherwise. A key already present is not added twice.

Every step is idempotent: re-running it is safe.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PublicKeyPath,
  [string]$User = $env:USERNAME,
  # Keep sshd reachable from the network (off by default, see step 3).
  [switch]$KeepNetworkListen
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Ok([string]$m) { Write-Host "  ok $m" -ForegroundColor Green }
function Note([string]$m) { Write-Host "     $m" -ForegroundColor DarkGray }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'run this script from an elevated PowerShell (Run as administrator).'
}
if (-not (Test-Path -LiteralPath $PublicKeyPath -PathType Leaf)) { throw "no public key at $PublicKeyPath" }
$pub = (Get-Content -LiteralPath $PublicKeyPath -Raw).Trim()
if ($pub -notmatch '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+) [A-Za-z0-9+/=]+') { throw "$PublicKeyPath is not an OpenSSH public key" }

# 1. OpenSSH Server
$cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
if (-not $cap) { throw 'this Windows edition offers no OpenSSH.Server capability' }
if ($cap.State -ne 'Installed') {
  Add-WindowsCapability -Online -Name $cap.Name | Out-Null
  Ok "installed $($cap.Name)"
} else { Ok 'OpenSSH Server already installed' }

# 3. loopback only -- before the first start, so it never listens wider.
$cfg = Join-Path $env:ProgramData 'ssh\sshd_config'
if (-not (Test-Path -LiteralPath $cfg)) {
  # The service writes its default config on first start.
  Start-Service sshd; Stop-Service sshd
}
if (-not $KeepNetworkListen) {
  $text = Get-Content -LiteralPath $cfg -Raw
  if ($text -notmatch '(?m)^\s*ListenAddress\s') {
    $block = "# swarm-os: reached through Docker Desktop's host loopback only`r`nListenAddress 127.0.0.1`r`nListenAddress ::1`r`n"
    Set-Content -LiteralPath $cfg -Value ($block + $text) -Encoding ascii -NoNewline
    Ok 'sshd listens on 127.0.0.1 and ::1 only'
  } else { Note 'sshd_config already has a ListenAddress -- left as it is' }
  Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue | Disable-NetFirewallRule
}

# 2. service
Set-Service -Name sshd -StartupType Automatic
Restart-Service -Name sshd
Ok 'sshd running, starts automatically'

# 4. key
$isAdmin = $false
try {
  $members = Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { ($_.Name -split '\\')[-1] }
  $isAdmin = $members -contains $User
} catch { Note "could not list the Administrators group ($($_.Exception.Message)); assuming $User is not an administrator" }

if ($isAdmin) {
  $keys = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
} else {
  $profileDir = (Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -like "*\$User" } | Select-Object -First 1).LocalPath
  if (-not $profileDir) { throw "no profile directory found for $User" }
  New-Item -ItemType Directory -Force -Path (Join-Path $profileDir '.ssh') | Out-Null
  $keys = Join-Path $profileDir '.ssh\authorized_keys'
}
$existing = if (Test-Path -LiteralPath $keys) { Get-Content -LiteralPath $keys } else { @() }
$keyBody = ($pub -split ' ')[1]
if ($existing | Where-Object { $_ -match [regex]::Escape($keyBody) }) {
  Ok "key already authorised in $keys"
} else {
  Add-Content -LiteralPath $keys -Value $pub -Encoding ascii
  Ok "key authorised in $keys"
}
if ($isAdmin) {
  # sshd refuses this file unless only Administrators and SYSTEM can touch it.
  & icacls.exe $keys /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
  Ok 'administrators_authorized_keys restricted to Administrators and SYSTEM'
}
Note "test it: ssh -i <private key> $User@127.0.0.1 claude --version"
