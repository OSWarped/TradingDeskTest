param(
  [Parameter(Mandatory)][string]$ArtifactDirectory,
  [Parameter(Mandatory)][string]$Gpgv,
  [Parameter(Mandatory)][string]$VisualStudio
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$inputs = (Resolve-Path -LiteralPath $ArtifactDirectory).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('td-wal-qualification-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$oldAddon = $env:TD_QUALIFICATION_OWNER_ADDON
$oldLegacyNode = $env:TD_QUALIFICATION_LEGACY_NODE
$oldPath = $env:Path
$env:TD_QUALIFICATION_LEGACY_NODE = (Get-Command node.exe -ErrorAction Stop).Source
try {
  Push-Location $inputs
  try {
    $signed = Join-Path $work 'checksums.txt'
    $status = & $Gpgv --keyring ./pubring.kbx --status-fd 1 --output $signed SHASUMS256.txt.asc
    if ($LASTEXITCODE -ne 0 -or -not ($status -cmatch '^\[GNUPG:\] VALIDSIG 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356 ')) {
      throw 'Node release signature rejected'
    }
    $hashes = Get-Content -LiteralPath $signed
    function Assert-Artifact([string]$Path, [string]$ManifestName) {
      $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
      if ("$hash  $ManifestName" -cnotin $hashes) { throw "Hash mismatch: $ManifestName" }
    }
    Assert-Artifact 'node.zip' 'node-v24.16.0-win-x64.zip'
    Assert-Artifact 'headers.tgz' 'node-v24.16.0-headers.tar.gz'
    Assert-Artifact 'node.lib' 'win-x64/node.lib'
    Expand-Archive -LiteralPath 'node.zip' -DestinationPath $work
    & tar.exe -xf 'headers.tgz' -C $work
    if ($LASTEXITCODE -ne 0) { throw 'Header extraction failed' }
    $nodeDirectory = Join-Path $work 'node-v24.16.0-win-x64'
    $node = Join-Path $nodeDirectory 'node.exe'
    Assert-Artifact $node 'win-x64/node.exe'
  } finally {
    Pop-Location
  }
  Import-Module (Join-Path $VisualStudio 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
  Enter-VsDevShell -VsInstallPath $VisualStudio -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
  $addon = Join-Path $work 'wal_owner.node'
  & cl.exe /nologo /std:c++20 /EHsc /LD "/I$work\node-v24.16.0\include\node" "/Fo$work\ownership.obj" "/Fe$addon" (Join-Path $PSScriptRoot 'ownership.cc') (Join-Path $inputs 'node.lib')
  if ($LASTEXITCODE -ne 0) { throw 'Native source build failed' }
  $env:TD_QUALIFICATION_OWNER_ADDON = $addon
  $env:Path = "$nodeDirectory;$env:Path"
  Push-Location $repo
  try {
    @'
import { assertWalRuntime } from './src/infrastructure/wal-runtime.ts';
assertWalRuntime();
'@ | & $node --import tsx --input-type=module -
    if ($LASTEXITCODE -ne 0) { throw 'Attested runtime probe failed' }
    $legacyReport = Join-Path $work 'installed-results.json'
    $legacyVersion = & $env:TD_QUALIFICATION_LEGACY_NODE --version
    if ($LASTEXITCODE -ne 0 -or $legacyVersion -ne 'v24.14.0') { throw 'Installed runtime mismatch' }
    Remove-Item Env:TD_QUALIFICATION_OWNER_ADDON
    try {
      & $env:TD_QUALIFICATION_LEGACY_NODE node_modules/vitest/vitest.mjs run --reporter=json "--outputFile=$legacyReport"
      if ($LASTEXITCODE -ne 0) { throw 'Installed test suite failed' }
    } finally {
      $env:TD_QUALIFICATION_OWNER_ADDON = $addon
    }
    $report = Join-Path $work 'results.json'
    & $node (Join-Path $nodeDirectory 'node_modules\npm\bin\npm-cli.js') run build
    if ($LASTEXITCODE -ne 0) { throw 'Compiled lifecycle fixture build failed' }
    & $node node_modules/vitest/vitest.mjs run --reporter=json "--outputFile=$report"
    if ($LASTEXITCODE -ne 0) { throw 'Attested test suite failed' }
    @'
import { readFileSync } from 'node:fs';
import { validateQualificationReport } from './native/wal-owner/qualification-scenarios.ts';
validateQualificationReport(JSON.parse(readFileSync(process.argv[2], 'utf8')), 'installed');
validateQualificationReport(JSON.parse(readFileSync(process.argv[3], 'utf8')), 'attested');
'@ | & $node --import tsx --input-type=module - $legacyReport $report
    if ($LASTEXITCODE -ne 0) { throw 'Mandatory scenario evidence rejected' }
    & $node (Join-Path $nodeDirectory 'node_modules\npm\bin\npm-cli.js') run check
    if ($LASTEXITCODE -ne 0) { throw 'Attested npm check failed' }
  } finally {
    Pop-Location
  }
  Write-Output "Qualification evidence: $work"
} finally {
  $env:TD_QUALIFICATION_OWNER_ADDON = $oldAddon
  $env:TD_QUALIFICATION_LEGACY_NODE = $oldLegacyNode
  $env:Path = $oldPath
}
