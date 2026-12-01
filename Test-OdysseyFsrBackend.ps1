#Requires -Version 7.2
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Stage)

$ErrorActionPreference = 'Stop'
$directory = Get-Item -LiteralPath $Stage
if (!$directory.PSIsContainer -or (Test-Path (Join-Path $directory.FullName 'ACOdyssey.exe'))) {
    throw 'Point the backend test at the staging directory.'
}

# An isolated PowerShell process keeps the third-party DLL and its hooks out of the calling shell.
& (Join-Path $PSHOME 'pwsh.exe') -NoProfile -File (Join-Path $PSScriptRoot 'probe/Invoke-Probe.ps1') -Stage $directory.FullName
if ($LASTEXITCODE -ne 0) { throw "Backend probe exited with code $LASTEXITCODE." }

$log = Get-Content -LiteralPath (Join-Path $directory.FullName 'OptiScaler.log') -Raw
if ($log -notmatch 'Creating new fsr31_12 feature' -or
    $log -notmatch 'FSR\.UpscalerIndex: 0\b' -or
    $log -notmatch 'FFX upscaler \[0\]: 4\.1\.2\b') {
    throw 'The frame rendered, but the OptiScaler log did not confirm FSR 4.1.2 at the configured provider index.'
}
'Verified FSR 4.1.2 through DX11-to-DX12 interop.'
