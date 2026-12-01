#Requires -Version 7.2
param([Parameter(Mandatory)][string]$Stage)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $Stage
[Environment]::CurrentDirectory = $Stage
Add-Type -Path (Join-Path $PSScriptRoot 'BackendProbe.cs')
[Odyssey.BackendProbe]::Run($Stage)
