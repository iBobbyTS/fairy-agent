#Requires -Version 5.1
<#
.SYNOPSIS
  Installs the per-device DSH bridge on Windows as a logon task.

.DESCRIPTION
  Replaces mac/install-launch-agent.sh on Windows. There is no launchd socket activation
  here, so the bridge runs resident from logon and is restarted on failure; it still binds
  only to 127.0.0.1 and never opens a public port.

  Run as the normal logged-in user, from an ordinary (non-elevated) PowerShell window.
  The task is registered for that user with RunLevel Limited.

.PARAMETER DashboardHost
  Worker dashboard hostname used by the offline fallback page, e.g. dsh-devices.example.workers.dev.
  Defaults to $env:DSH_DASHBOARD_HOST.

.PARAMETER BridgePort
  Loopback port the Tunnel and VPC Service target. Defaults to 39391.

.PARAMETER RegistryDir
  Directory holding bridge.key, bridge.config.json and the Desktop-written host.json.
  Defaults to %USERPROFILE%\.dsh-cloudflare.

.PARAMETER WatchdogMinutes
  Re-arm interval in minutes. Task Scheduler does not restart a task whose process was killed
  externally (it reports 0xFFFFFFFF instead of a failure), and a LogonTrigger ignores its own
  repetition, so the task also carries a time trigger that repeats every N minutes.
  MultipleInstances=IgnoreNew makes each repeat a no-op while the bridge is alive and a restart
  when it is gone. 0 disables the repeat.

.PARAMETER RotateKey
  Regenerate bridge.key even if one already exists. Relies on the key being re-uploaded to
  Cloudflare, so the old secret keeps working only until you rotate it there too.

.PARAMETER DryRun
  Validate everything and print the actions without writing files or registering a task.

.PARAMETER ManagedUpdates
  Enroll the bridge in automatic main-branch updates. The Desktop plugin remains
  independently installed. Migration replaces the listener once.

.PARAMETER Uninstall
  Unregister the scheduled task. Key and registry files are kept on purpose.

.EXAMPLE
  .\windows\install-bridge.ps1 -DashboardHost dsh.ibobby.app
#>
[CmdletBinding()]
param(
  [string]$DashboardHost = $env:DSH_DASHBOARD_HOST,
  [int]$BridgePort = 39391,
  [string]$RegistryDir = (Join-Path $env:USERPROFILE '.dsh-cloudflare'),
  [string]$TaskName = 'dsh-cloudflare-bridge',
  [ValidateRange(0, 1440)][int]$WatchdogMinutes = 1,
  [switch]$RotateKey,
  [switch]$ManagedUpdates,
  [switch]$DryRun,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  throw 'This installer requires Windows. On macOS use ./mac/install-launch-agent.sh.'
}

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
  Write-Host "Key, config and registry stay in $RegistryDir; delete that folder to revoke the device."
  return
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCommand) { throw 'Node.js >=22 required (winget install OpenJS.NodeJS.LTS).' }
$node = $nodeCommand.Source
$nodeVersion = (& $node --version).Trim()
$nodeMajor = [int](($nodeVersion -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 22) { throw "Node.js >=22 required (found $nodeVersion)." }

if ([string]::IsNullOrWhiteSpace($DashboardHost)) {
  throw 'Set -DashboardHost (or DSH_DASHBOARD_HOST) to the Worker dashboard hostname, e.g. dsh-devices.example.workers.dev'
}
$DashboardHost = $DashboardHost.Trim().TrimEnd('/')

$keyFile = Join-Path $RegistryDir 'bridge.key'
$configPath = Join-Path $RegistryDir 'bridge.config.json'
$launcher = Join-Path $PSScriptRoot 'run-bridge.mjs'
if (-not (Test-Path -LiteralPath $launcher)) { throw "Missing launcher script: $launcher" }
$legacyLauncher = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\windows\run-bridge.mjs'))
$managedLauncher = Join-Path $RegistryDir 'bridge-updates\supervisor.mjs'
$legacyManagedLauncher = Join-Path $RegistryDir 'updates\supervisor.mjs'
$useManagedUpdates = $ManagedUpdates -or (Test-Path -LiteralPath $managedLauncher) -or (Test-Path -LiteralPath $legacyManagedLauncher)
if ($useManagedUpdates) {
  $git = (Get-Command git -ErrorAction Stop).Source
}

Write-Host "Node:    $node ($nodeVersion)"
Write-Host "User:    $me"
Write-Host "Data:    $RegistryDir"
Write-Host "Port:    127.0.0.1:$BridgePort"
Write-Host "Dashboard: $DashboardHost"

# --- key -------------------------------------------------------------------------------
$key = $null
if (-not $RotateKey -and (Test-Path -LiteralPath $keyFile)) {
  $key = (Get-Content -Raw -LiteralPath $keyFile).Trim()
}
if ([string]::IsNullOrWhiteSpace($key)) {
  if ($DryRun) {
    $key = 'DRYRUN'
    Write-Host "[dry-run] would generate a new 32-byte key at $keyFile."
  } else {
    if (-not (Test-Path -LiteralPath $RegistryDir)) { New-Item -ItemType Directory -Path $RegistryDir -Force | Out-Null }
    $key = (& $node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))").Trim()
    # No trailing newline: this exact string becomes the Wrangler secret.
    [IO.File]::WriteAllText($keyFile, $key, (New-Object Text.UTF8Encoding($false)))
    Write-Host "Generated per-machine key: $keyFile"
  }
}

# --- config the launcher turns into environment variables ------------------------------
$config = [ordered]@{
  sharedKey     = $key
  dashboardHost = $DashboardHost
  bridgePort    = $BridgePort
  idleMillis    = 0
  registry      = (Join-Path $RegistryDir 'host.json')
}
if (Test-Path -LiteralPath $configPath) {
  $previousConfig = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
  foreach ($field in @('appPath', 'processPattern')) {
    $property = $previousConfig.PSObject.Properties[$field]
    if ($null -ne $property -and $property.Value) { $config[$field] = $property.Value }
  }
}
$configJson = $config | ConvertTo-Json
if ($DryRun) {
  Write-Host "[dry-run] would write $configPath."
} else {
  [IO.File]::WriteAllText($configPath, $configJson, (New-Object Text.UTF8Encoding($false)))
}

# --- local secrecy ---------------------------------------------------------------------
# POSIX uses chmod 700/600. The Windows equivalent is dropping inherited ACEs so only the
# owner and SYSTEM can read the key and the Host token. The folder is handled without /T:
# inheritance flags such as (OI)(CI) are meaningless on a file, and letting icacls recurse
# with them left existing files with an EMPTY DACL (which denies even the owner).
function Set-PrivateAcl {
  param([string]$Path)
  & icacls.exe $Path /inheritance:r /grant:r "${me}:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" *> $null
  if ($LASTEXITCODE -ne 0) { Write-Warning "icacls returned $LASTEXITCODE for $Path." }

  foreach ($file in Get-ChildItem -LiteralPath $Path -File -Force) {
    & icacls.exe $file.FullName /inheritance:r /grant:r "${me}:F" /grant:r "SYSTEM:F" *> $null
    if ($LASTEXITCODE -ne 0) { Write-Warning "icacls returned $LASTEXITCODE for $($file.FullName)." }
    if ((Get-Acl -LiteralPath $file.FullName).Access.Count -eq 0) {
      throw "Access control for $($file.FullName) ended up empty; refusing to leave a sealed file behind."
    }
  }

  $acl = Get-Acl -LiteralPath $Path
  if ($acl.Access.Count -eq 0) { throw "Access control for $Path ended up empty." }
  $extra = $acl.Access | Where-Object { [string]$_.IdentityReference -notin @($me, 'NT AUTHORITY\SYSTEM') }
  if ($extra) { Write-Warning "ACL still grants: $(($extra.IdentityReference | ForEach-Object { [string]$_ }) -join ', ')" }
}
if ($DryRun) {
  Write-Host "[dry-run] would restrict the ACL of $RegistryDir to $me and SYSTEM."
} else {
  Set-PrivateAcl -Path $RegistryDir
  if ($useManagedUpdates) {
    & $node (Join-Path $PSScriptRoot '..\device\install.mjs') $RegistryDir $git
    if ($LASTEXITCODE -ne 0) { throw 'Managed bridge enrollment failed. The current task was left running.' }
  }
}

# --- logon task ------------------------------------------------------------------------
$taskLauncher = if ($useManagedUpdates) { $managedLauncher } else { $launcher }
. (Join-Path $PSScriptRoot 'hidden-node-task.ps1')
$action = New-HiddenNodeTaskAction -Node $node -Entry $taskLauncher -NodeArguments @($RegistryDir) -WorkingDirectory $PSScriptRoot
$triggers = @(New-ScheduledTaskTrigger -AtLogOn -User $me)
if ($WatchdogMinutes -gt 0) {
  # A <Repetition> inside a LogonTrigger is ignored by the scheduler (its NextRunTime stays
  # empty), so self-healing needs a real time trigger. IgnoreNew turns each fire into a no-op
  # while the bridge is healthy and a restart when it is gone.
  $triggers += New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $WatchdogMinutes)
}
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited

if ($DryRun) {
  Write-Host "[dry-run] would register hidden logon task '$TaskName' -> $($action.Execute) $($action.Arguments) (re-armed every $WatchdogMinutes min)."
} else {
  $previous = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $previous) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

  # A task instance can outlive Stop-ScheduledTask (for example a bridge started by hand).
  # Only processes running our own launcher are touched, then the port must be free.
  foreach ($listener in Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    if ($null -ne $process -and ($process.CommandLine -like "*$launcher*" -or $process.CommandLine -like "*$legacyLauncher*" -or $process.CommandLine -like "*$managedLauncher*" -or $process.CommandLine -like "*$legacyManagedLauncher*")) {
      Stop-Process -Id $listener.OwningProcess -Force -ErrorAction SilentlyContinue
    }
  }
  for ($waited = 0; $waited -lt 40; $waited++) {
    if ($null -eq (Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 250
  }
  $holder = Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue
  if ($null -ne $holder) {
    throw "Port $BridgePort is already in use by process $($holder.OwningProcess); stop it or pass -BridgePort."
  }

  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings `
    -Principal $principal -Force `
    -Description "DSH Cloudflare per-device bridge: starts at logon, re-armed every $WatchdogMinutes min, loopback only." | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  for ($waited = 0; $waited -lt 20; $waited++) {
    if ($null -ne (Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  $registered = Get-ScheduledTask -TaskName $TaskName
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host "Task '$TaskName': $($registered.State); last result $($info.LastTaskResult)."
}

# --- verify ----------------------------------------------------------------------------
if (-not $DryRun) {
  try {
    $status = Invoke-RestMethod -Uri "http://127.0.0.1:$BridgePort/bridge/status" `
      -Headers @{ 'x-dsh-bridge-key' = $key } -TimeoutSec 5
    Write-Host "bridge/status: $($status | ConvertTo-Json -Compress)"
  } catch {
    Write-Warning "Bridge did not answer on 127.0.0.1:$BridgePort yet: $($_.Exception.Message)"
    Write-Host "Check $(Join-Path $RegistryDir 'bridge.log') for the startup line."
  }
}

Write-Host ''
Write-Host "Per-machine key: $keyFile"
Write-Host 'Copy its CONTENT into the Worker secret (BRIDGE_KEY_MAC1 or BRIDGE_KEY_MAC2):'
Write-Host '  npx wrangler secret put BRIDGE_KEY_MAC1'
Write-Host "Point the Tunnel application and the Workers VPC Service at 127.0.0.1:$BridgePort."
Write-Host 'Desktop must run in this same logged-in session; the bridge survives sleep/lock.'
Write-Host "Uninstall: .\windows\install-bridge.ps1 -Uninstall"
