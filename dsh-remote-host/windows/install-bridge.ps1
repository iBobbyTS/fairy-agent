#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$DashboardHost,
  [int]$BridgePort,
  [string]$RegistryDir,
  [string]$TaskName,
  [int]$WatchdogMinutes,
  [switch]$RotateKey,
  [switch]$ManagedUpdates,
  [switch]$DryRun,
  [switch]$Uninstall
)
& (Join-Path $PSScriptRoot '..\integrations\dsh\windows\install-bridge.ps1') @PSBoundParameters
