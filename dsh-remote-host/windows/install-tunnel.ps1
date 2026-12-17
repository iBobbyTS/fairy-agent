#Requires -Version 5.1
[CmdletBinding()]
param(
  [string]$TunnelName,
  [string]$TunnelId,
  [string]$Hostname,
  [int]$BridgePort,
  [string]$DataDir,
  [string]$CredentialsFile,
  [string]$CloudflaredPath,
  [string]$TaskName,
  [int]$WatchdogMinutes,
  [switch]$DryRun,
  [switch]$Uninstall
)
& (Join-Path $PSScriptRoot '..\integrations\dsh\windows\install-tunnel.ps1') @PSBoundParameters
