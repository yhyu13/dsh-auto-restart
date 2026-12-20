param(
  [switch]$DryRun,
  [switch]$Uninstall,
  [string]$ProfileDir = $env:DSH_INSTALL_PROFILE_DIR,
  [string]$LocalPluginsDir = $env:DSH_INSTALL_LOCAL_PLUGINS_DIR,
  [string]$SourceDir = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'install-desktop.mjs'
$nodeExe = $null
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd) { $nodeExe = $cmd.Source }
if (-not $nodeExe) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'),
    (Join-Path $env:ProgramFiles 'nodejs\node.exe')
  )
  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { $nodeExe = $c; break } }
}
if (-not $nodeExe) { Write-Error 'node.exe not found. Install Node.js 22 or start this script from a machine with the DSH runtime.'; exit 1 }
$nodeArgs = @($script)
if ($DryRun) { $nodeArgs += '--dry-run' }
if ($Uninstall) { $nodeArgs += '--uninstall' }
if ($ProfileDir) { $nodeArgs += @('--profile-dir', $ProfileDir) }
if ($LocalPluginsDir) { $nodeArgs += @('--local-plugins-dir', $LocalPluginsDir) }
if ($SourceDir) { $nodeArgs += @('--source-dir', $SourceDir) }
& $nodeExe @nodeArgs
exit $LASTEXITCODE
