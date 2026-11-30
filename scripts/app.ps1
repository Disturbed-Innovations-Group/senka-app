<#
.SYNOPSIS
  Open Senka in its own window.

.DESCRIPTION
  A frame around the page the daemon already serves. The daemon is started if
  nothing is listening, and left alone if something is.

  This exists mainly to clear ELECTRON_RUN_AS_NODE. VS Code sets it for its
  extension host, so a terminal opened inside the editor inherits it -- and with
  it set, Electron starts as plain Node, has no window API, and fails with an
  error that points at the app's source rather than at the environment.
  Measured 2026-09-19.

.EXAMPLE
  ./scripts/app.ps1
  ./scripts/app.ps1 -Build      # make an installer instead of running it
#>
[CmdletBinding()]
param(
    [switch]$Build,
    [int]$Port = 7777
)

$ErrorActionPreference = 'Stop'
$appDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'app'

if (-not (Test-Path -LiteralPath (Join-Path $appDir 'node_modules\electron\dist\electron.exe'))) {
    Write-Host 'Electron is not installed yet.' -Foreground Yellow
    Write-Host "  cd $appDir" -Foreground Cyan
    Write-Host '  npm install' -Foreground Cyan
    Write-Host ''
    Write-Host 'It downloads about 270 MB once.' -Foreground DarkGray
    exit 1
}

# Removed, not emptied: an empty string still counts as set, and Electron only
# checks for presence.
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:SENKA_PORT = "$Port"

Push-Location $appDir
try {
    # The icon is generated, not committed -- same rule as the .vsix: a binary
    # in the tree drifts from the code that claims to produce it. Regenerated
    # here because this path does not go through npm's scripts.
    if (-not (Test-Path -LiteralPath (Join-Path $appDir 'icon.png'))) {
        & node (Join-Path $appDir 'make-icon.mjs') | Out-Null
        # The window still opens without it, with Electron's default icon; the
        # reason is make-icon's own message, printed above.
        if ($LASTEXITCODE -ne 0) { Write-Warning 'make-icon.mjs failed (see above); the window opens without the Senka icon' }
    }

    if ($Build) {
        Write-Host 'Building the installer. This takes a few minutes.' -Foreground Cyan
        & npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        $out = Join-Path $appDir 'dist'
        Write-Host ''
        Write-Host 'Installer written to:' -Foreground Green
        Get-ChildItem -LiteralPath $out -Filter '*.exe' -ErrorAction SilentlyContinue |
            ForEach-Object { Write-Host "  $($_.FullName)" -Foreground Cyan }
        exit 0
    }

    & (Join-Path $appDir 'node_modules\electron\dist\electron.exe') $appDir
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
