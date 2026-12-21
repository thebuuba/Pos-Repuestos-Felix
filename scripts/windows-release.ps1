param(
  [string]$Notes = '',
  [string]$Client = 'repuestos-felix'
)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $workspace

$slug = $Client.Trim().ToLowerInvariant()
$isDefault = ($slug -eq 'repuestos-felix')
$profilePath = Join-Path $workspace ("clients/$slug/profile.json")
if (-not (Test-Path -LiteralPath $profilePath)) {
  throw ("No existe el perfil del taller '$slug' en $profilePath.")
}
$profile = Get-Content -LiteralPath $profilePath -Raw -Encoding UTF8 | ConvertFrom-Json
$config = Get-Content -LiteralPath src-tauri/tauri.conf.json -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $config.version
$tag = $profile.windows.releaseTagPrefix + $version
$repo = $profile.windows.githubRepo
if (-not $repo -or $repo -like '*REEMPLAZAR*') {
  throw "Configura windows.githubRepo real en clients/$slug/profile.json antes de publicar."
}
$releaseDir = if ($isDefault) {
  Join-Path $workspace 'dist/releases'
} else {
  Join-Path $workspace ("dist/releases/$slug")
}
$installer = Join-Path $releaseDir ($profile.windows.installerPrefix + '-' + $version + '-windows-x64-setup.exe')
$sig = $installer + '.sig'
$latest = Join-Path $releaseDir 'latest.json'
$sha = Join-Path $releaseDir 'SHA256.txt'

foreach ($file in @($installer, $sig, $latest, $sha)) {
  if (-not (Test-Path -LiteralPath $file)) {
    throw ('Falta el artefacto de release: ' + $file + '. Ejecuta primero pnpm build:windows' + ($(if ($isDefault) { '' } else { " -Client $slug" })) + '.')
  }
}

if (-not $Notes) {
  $Notes = $profile.brand.name + ' ' + $tag + ' para Windows (con actualización automática firmada).'
}

$exists = $false
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& gh release view $tag --repo $repo *> $null
if ($LASTEXITCODE -eq 0) { $exists = $true }
$ErrorActionPreference = $prevEap

if ($exists) {
  & gh release upload $tag $installer $sig $latest $sha --repo $repo --clobber
  if ($LASTEXITCODE -ne 0) { throw 'No se pudieron subir los archivos del release existente.' }
} else {
  & gh release create $tag $installer $sig $latest $sha --repo $repo --title ($profile.brand.name + ' ' + $tag) --notes $Notes --latest
  if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el release en GitHub.' }
}

Write-Output ('Release publicado en GitHub (' + $repo + '): ' + $tag)
