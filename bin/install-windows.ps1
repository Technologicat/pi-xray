<#
.SYNOPSIS
  Install the pi-xray tools on Windows by generating launchers in a PATH directory.

.DESCRIPTION
  POSIX installs these tools with a symlink; Windows needs something cmd.exe will run from PATH, and a
  generated .cmd rather than a static one on purpose. A static shim would have to find the code from
  its own location, and %~dp0 does not do that reliably: when the batch file is reached by a bare PATH
  lookup, %0 carries the name as typed and %~dp0 expands against the *caller's* current directory, so
  the shim looks for pi-ctx.mjs beside whatever directory the user happened to be standing in. That is
  not a documentation problem — it was reproduced on a real Windows runner.

  So the absolute path is written in at install time. The cost is that moving the checkout means
  re-running this script, which is one command and is the same obligation npm installs already carry.

.PARAMETER BinDir
  Where the launchers go. Must be on PATH. Defaults to $env:USERPROFILE\.pi\agent\bin, which is where
  pi looks for its own helper binaries, so an existing pi install usually has it there already.

.EXAMPLE
  .\install-windows.ps1
  .\install-windows.ps1 -BinDir "$env:LOCALAPPDATA\Programs\pi-xray"
#>
param(
  [string]$BinDir = "$env:USERPROFILE\.pi\agent\bin"
)

$ErrorActionPreference = "Stop"
$Source = $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "node is not on PATH - install Node 22.19 or newer (pi's own floor) and re-run."
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

foreach ($tool in @("pi-ctx", "pi-salvage", "pi-transcript")) {
  $target = Join-Path $Source "$tool.mjs"
  if (-not (Test-Path $target)) { throw "missing $target - is this script still inside the repo's bin\ ?" }
  $line = '@echo off' + "`r`n" + 'node "' + (Resolve-Path $target).Path + '" %*' + "`r`n"
  $dest = Join-Path $BinDir "$tool.cmd"
  Set-Content -Path $dest -Value $line -Encoding ascii -NoNewline
  Write-Host "installed $dest"
}

Write-Host ""
Write-Host "Restart any open cmd/PowerShell windows, then run: pi-ctx"
if (-not (($env:PATH -split ';') -contains $BinDir)) {
  Write-Host ""
  Write-Host "NOTE: $BinDir is not on your PATH. To add it for your user:"
  # Built by concatenation: PowerShell escapes a double quote as "" inside a double-quoted string, so
  # writing \" here would print literal backslashes into the command the user is meant to paste.
  $hint = '[Environment]::SetEnvironmentVariable("PATH", $env:PATH;' + $BinDir + ', "User")'
  Write-Host "  $hint"
}
