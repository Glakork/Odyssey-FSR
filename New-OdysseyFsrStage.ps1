#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$DlssInput,
    [Parameter(Mandatory)][string]$OptiScalerInput,
    [string]$Output = (Join-Path $PSScriptRoot 'stage')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Copy-Dependencies {
    param([string]$InputPath, [System.Collections.IDictionary]$Files, [string]$Destination)

    $source = Get-Item -LiteralPath $InputPath
    $archive = $null
    try {
        if (!$source.PSIsContainer -and $source.Extension -eq '.zip') {
            $archive = [IO.Compression.ZipFile]::OpenRead($source.FullName)
        }
        if (!$source.PSIsContainer -and $source.Extension -eq '.7z') {
            $tar = (Get-Command tar.exe -CommandType Application).Source
            & $tar -xf $source.FullName -C $Destination @($Files.Keys)
            if ($LASTEXITCODE -ne 0) { throw "Could not extract the required files from $($source.Name)." }
        }

        foreach ($name in $Files.Keys) {
            $target = Join-Path $Destination $Files[$name]
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
            if ($source.PSIsContainer) {
                [IO.File]::Copy((Join-Path $source.FullName $name), $target)
            } elseif ($null -ne $archive) {
                $entries = @($archive.Entries | Where-Object { $_.FullName -ceq $name })
                if ($entries.Count -ne 1) { throw "Expected one '$name' entry in $($source.Name)." }
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $target)
            } elseif ($source.Extension -eq '.7z') {
                $extracted = Get-Item -LiteralPath (Join-Path $Destination $name)
                if ($extracted.PSIsContainer -or ($extracted.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw "Expected an ordinary file for '$name'."
                }
                if ($name -cne $Files[$name]) { [IO.File]::Move($extracted.FullName, $target) }
            } else {
                throw "Use an extracted folder, .zip or .7z. Received '$($source.Name)'."
            }
            if ((Get-Item -LiteralPath $target).Length -eq 0) { throw "Empty dependency '$name'." }
        }
    } finally {
        if ($null -ne $archive) { $archive.Dispose() }
    }
}

$dlssFiles = [ordered]@{
    'dxgi.dll'               = 'ReShade64.dll'
    'ACOdyssey-DLSS.addon64'  = 'ACOdyssey-DLSS.addon64'
    'ACOdyssey-DLSS.ini'      = 'ACOdyssey-DLSS.ini'
    'nvngx_dlss.dll'          = 'nvngx_dlss.dll'
    'ReShade.ini'            = 'ReShade.ini'
    'ReShadePreset.ini'      = 'ReShadePreset.ini'
}
$optiFiles = [ordered]@{
    'OptiScaler.dll'                    = 'dxgi.dll'
    'amd_fidelityfx_dx12.dll'            = 'amd_fidelityfx_dx12.dll'
    'amd_fidelityfx_upscaler_dx12.dll'   = 'amd_fidelityfx_upscaler_dx12.dll'
    'D3D12_Optiscaler/D3D12Core.dll'     = 'D3D12_Optiscaler/D3D12Core.dll'
}

$outputPath = [IO.Path]::GetFullPath($Output, (Get-Location).ProviderPath)
$parent = [IO.Path]::GetDirectoryName($outputPath)
if (!$parent -or (Test-Path -LiteralPath $outputPath)) {
    throw "Specify a new staging directory. '$outputPath' already exists or is a volume root."
}

$draft = Join-Path $parent ('.odyssey-fsr-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($draft) | Out-Null
try {
    Copy-Dependencies $DlssInput $dlssFiles $draft
    Copy-Dependencies $OptiScalerInput $optiFiles $draft
    $proxy = Get-Item -LiteralPath (Join-Path $draft 'dxgi.dll')
    if ($proxy.VersionInfo.ProductVersion -notmatch '^0\.9\.5-final\b') {
        throw "Expected OptiScaler v0.9.5-final. Found '$($proxy.VersionInfo.ProductVersion)'."
    }
    $upscaler = Get-Item -LiteralPath (Join-Path $draft 'amd_fidelityfx_upscaler_dx12.dll')
    if ($upscaler.VersionInfo.ProductVersion -notmatch '^4\.1\.2(?:\.|$)') {
        throw "Expected FidelityFX upscaler 4.1.2 from OptiScaler v0.9.5. Found '$($upscaler.VersionInfo.ProductVersion)'."
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'OptiScaler.odyssey.ini') -Destination (Join-Path $draft 'OptiScaler.ini')
    $addonConfig = Join-Path $draft 'ACOdyssey-DLSS.ini'
    $ini = [IO.File]::ReadAllText($addonConfig)
    foreach ($setting in ([ordered]@{ Enabled = 1; ReflexMode = 0; LogLevel = 1 }).GetEnumerator()) {
        $pattern = '(?m)^' + $setting.Key + '\s*=[^\r\n]*'
        if ([regex]::Matches($ini, $pattern).Count -ne 1) {
            throw "Expected one '$($setting.Key)' entry in the Odyssey add-on configuration."
        }
        $ini = [regex]::Replace($ini, $pattern, "$($setting.Key)=$($setting.Value)")
    }
    [IO.File]::WriteAllText($addonConfig, $ini)

    # Both paths are siblings. An existing destination causes the rename to fail.
    [IO.Directory]::Move($draft, $outputPath)
} catch {
    Write-Warning "Staging stopped. Any partial files are in '$draft'."
    throw
}

Get-Item -LiteralPath $outputPath
