function New-HiddenNodeTaskAction {
  param([string]$Node, [string]$Entry, [string[]]$NodeArguments, [string]$WorkingDirectory)

  $hostExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
  $wrapper = Join-Path $PSScriptRoot '..\..\..\windows\hidden-node.js'
  $watcher = Join-Path $PSScriptRoot 'watch-task-parent.cjs'
  foreach ($file in @($hostExe, $wrapper, $watcher)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing background launcher: $file" }
  }
  $parts = @($wrapper, $Node, '--require', $watcher, $Entry) + $NodeArguments
  $arguments = foreach ($part in $parts) {
    if ($part -match '["%]') { throw "Unsupported character in background launcher path: $part" }
    '"' + $part + '"'
  }
  New-ScheduledTaskAction -Execute $hostExe -Argument ('//B //NoLogo ' + ($arguments -join ' ')) -WorkingDirectory $WorkingDirectory
}
