#Requires -Version 5.1
<#
.SYNOPSIS
  Installs the per-device cloudflared connector on Windows as a logon task.

.DESCRIPTION
  Pairs with install-bridge.ps1: the bridge listens on 127.0.0.1 and this connector is what
  makes that loopback reachable privately through Cloudflare Workers VPC. It runs as
  a per-user task instead of a Windows service so no elevation is needed.

  Prerequisites, run once as this user:
    cloudflared tunnel login                       # writes %USERPROFILE%\.cloudflared\cert.pem
    cloudflared tunnel create <name>               # prints the UUID, writes <uuid>.json

.PARAMETER TunnelId
  UUID of the named tunnel (the <uuid>.json credentials file name).

.PARAMETER BridgePort
  Loopback port the bridge listens on. Defaults to 39391.

.EXAMPLE
  .\integrations\dsh\windows\install-tunnel.ps1 -TunnelId 0123...
#>
[CmdletBinding()]
param(
  [string]$TunnelName = 'dsh-pc-1',
  [string]$TunnelId,
  [int]$BridgePort = 39391,
  [string]$DataDir = (Join-Path $env:USERPROFILE '.dsh-cloudflare'),
  [string]$CredentialsFile = '',
  [string]$CloudflaredPath = '',
  [string]$TaskName = 'dsh-cloudflared',
  [ValidateRange(0, 1440)][int]$WatchdogMinutes = 1,
  [switch]$DryRun,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows.' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $existing) {
    Write-Host "No scheduled task '$TaskName' is installed."
  } elseif ($DryRun) {
    Write-Host "[dry-run] would unregister scheduled task '$TaskName'."
  } else {
    if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
  }
  Write-Host "Tunnel credentials stay in $env:USERPROFILE\.cloudflared; the tunnel itself stays in Cloudflare."
  return
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCommand) { throw 'Node.js >=22 required (winget install OpenJS.NodeJS.LTS).' }
$node = $nodeCommand.Source

if ([string]::IsNullOrWhiteSpace($CloudflaredPath)) {
  $candidate = Join-Path $DataDir 'bin\cloudflared.exe'
  $CloudflaredPath = if (Test-Path -LiteralPath $candidate) { $candidate } else { (Get-Command cloudflared -ErrorAction SilentlyContinue).Source }
}
if ([string]::IsNullOrWhiteSpace($CloudflaredPath) -or -not (Test-Path -LiteralPath $CloudflaredPath)) {
  throw 'cloudflared not found. Download it to <DataDir>\bin\cloudflared.exe or install it and pass -CloudflaredPath.'
}
$cloudflaredVersion = (& $CloudflaredPath --version 2>&1 | Select-Object -First 1)

if ([string]::IsNullOrWhiteSpace($TunnelId)) { throw 'Set -TunnelId to the tunnel UUID printed by "cloudflared tunnel create".' }

if ([string]::IsNullOrWhiteSpace($CredentialsFile)) {
  $CredentialsFile = Join-Path $env:USERPROFILE ".cloudflared\$TunnelId.json"
}
if (-not (Test-Path -LiteralPath $CredentialsFile)) {
  if ($DryRun) {
    Write-Host "[dry-run] credentials would be expected at $CredentialsFile."
  } else {
    throw "Missing tunnel credentials: $CredentialsFile. Run 'cloudflared tunnel login' and 'cloudflared tunnel create $TunnelName' first."
  }
}

$launcher = Join-Path $PSScriptRoot 'run-tunnel.mjs'
if (-not (Test-Path -LiteralPath $launcher)) { throw "Missing launcher script: $launcher" }

$configPath = Join-Path $DataDir 'cloudflared.yml'
$config = @"
tunnel: $TunnelId
credentials-file: '$CredentialsFile'
no-autoupdate: true
ingress:
  - service: http_status:404
"@

Write-Host "Tunnel:   $TunnelName ($TunnelId)"
Write-Host "VPC target: http://127.0.0.1:$BridgePort (public ingress disabled)"
Write-Host "cloudflared: $cloudflaredVersion"
Write-Host "Task:     $TaskName (user $me)"

if ($DryRun) {
  Write-Host "[dry-run] would write $configPath :"
  Write-Host $config
} else {
  if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
  [IO.File]::WriteAllText($configPath, $config, (New-Object Text.UTF8Encoding($false)))
  Write-Host "Wrote $configPath"
}

# --- logon task with self-healing repeat, mirroring install-bridge.ps1 -----------------
. (Join-Path $PSScriptRoot 'hidden-node-task.ps1')
$action = New-HiddenNodeTaskAction -Node $node -Entry $launcher -NodeArguments @($configPath, $CloudflaredPath) -WorkingDirectory $DataDir
$triggers = @(New-ScheduledTaskTrigger -AtLogOn -User $me)
if ($WatchdogMinutes -gt 0) {
  $triggers += New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $WatchdogMinutes)
}
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited

if ($DryRun) {
  Write-Host "[dry-run] would register hidden logon task '$TaskName' -> $($action.Execute) $($action.Arguments) (re-armed every $WatchdogMinutes min)."
  return
}

$previous = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -ne $previous) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
  -Principal $principal -Force `
  -Description "DSH Cloudflare connector for ${TunnelName}: starts at logon, re-armed every $WatchdogMinutes min." | Out-Null
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 4

$registered = Get-ScheduledTask -TaskName $TaskName
Write-Host "Task '$TaskName': $($registered.State)."

if (Test-Path -LiteralPath $configPath) {
  $logPath = Join-Path $DataDir 'cloudflared.log'
  if (Test-Path -LiteralPath $logPath) {
    Write-Host "--- cloudflared.log (tail) ---"
    Get-Content -LiteralPath $logPath -Tail 6
  }
}
Write-Host ''
Write-Host "Next: create the Workers VPC Service on this tunnel and the Worker secret, then deploy."
Write-Host "  npx wrangler vpc service create $TunnelName --type http --tunnel-id $TunnelId --ipv4 127.0.0.1 --http-port $BridgePort"
Write-Host "  Get-Content -Raw `"$DataDir\bridge.key`" | npx wrangler secret put BRIDGE_KEY_PC1"
Write-Host "Uninstall: .\integrations\dsh\windows\install-tunnel.ps1 -Uninstall"
