param(
  [switch]$SkipFrontend,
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
$tauriBase = Get-Content -LiteralPath (Join-Path $workspace 'src-tauri/tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json

function Expand-HomePath([string]$RawPath) {
  if (-not $RawPath) { return '' }
  if ($RawPath.StartsWith('~/') -or $RawPath.StartsWith('~\')) {
    return Join-Path $env:USERPROFILE $RawPath.Substring(2)
  }
  return $RawPath
}

$cargoDirectory = Join-Path $env:USERPROFILE '.cargo/bin'
if (-not (Test-Path -LiteralPath (Join-Path $cargoDirectory 'cargo.exe'))) { throw 'Instala Rust/Cargo antes de compilar Windows.' }
$env:PATH = $cargoDirectory + [IO.Path]::PathSeparator + $env:PATH
$env:CARGO_BUILD_JOBS = '2'

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) { throw 'Faltan las herramientas de C++ de Visual Studio.' }
$buildTools = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $buildTools) { throw 'Falta el componente C++ x64 de Visual Studio.' }
$devShell = Join-Path $buildTools 'Common7/Tools/Launch-VsDevShell.ps1'
& $devShell -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Null
Set-Location -LiteralPath $workspace

$env:POS_WINDOW_TITLE = $profile.windows.windowTitle
$env:POS_DATA_FOLDER = $profile.windows.dataFolder

if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
  $defaultKey = Expand-HomePath $profile.windows.signingKeyPath
  $defaultPass = Expand-HomePath $profile.windows.signingPassPath
  if ($defaultKey -and (Test-Path -LiteralPath $defaultKey)) {
    $env:TAURI_SIGNING_PRIVATE_KEY = [IO.File]::ReadAllText($defaultKey).Trim()
    if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
      if ($defaultPass -and (Test-Path -LiteralPath $defaultPass)) {
        $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [IO.File]::ReadAllText($defaultPass).Trim()
      } else {
        $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
      }
    }
  }
}

$assetsDir = if ($isDefault) {
  Join-Path $workspace 'dist/operational'
} else {
  Join-Path $workspace ("dist/clients/$slug/operational")
}

if (-not $SkipFrontend) {
  & node.exe scripts/build-operational.mjs --client $slug --outdir $assetsDir
  if ($LASTEXITCODE -ne 0) { throw 'Falló la compilación de la interfaz.' }
}
& node.exe scripts/build-windows.mjs --client $slug --assets-dir $assetsDir
if ($LASTEXITCODE -ne 0) { throw 'Falló la preparación del paquete Windows.' }

$overridePath = $null
try {
  $tauriArgs = @('exec', 'tauri', 'build', '--target', 'x86_64-pc-windows-msvc', '--bundles', 'nsis')
  if (-not $isDefault) {
    if (-not $profile.windows.githubRepo -or $profile.windows.githubRepo -like '*REEMPLAZAR*') {
      throw "Configura windows.githubRepo real en clients/$slug/profile.json antes de compilar Windows."
    }
    if (-not $profile.windows.updaterPubkey -or $profile.windows.updaterPubkey -like '*REEMPLAZAR*') {
      throw "Configura windows.updaterPubkey real en clients/$slug/profile.json (genera la clave con: pnpm exec tauri signer generate -w ~/.tauri/$slug.key)."
    }
    $customIcon = Join-Path $workspace ("clients/$slug/icons/icon.ico")
    $bundleOverride = [ordered]@{
      shortDescription = $profile.windows.shortDescription
      windows = [ordered]@{
        nsis = [ordered]@{
          startMenuFolder = $profile.windows.startMenuFolder
        }
      }
    }
    if (Test-Path -LiteralPath $customIcon) {
      $bundleOverride.icon = @($customIcon)
    }
    $override = [ordered]@{
      productName = $profile.windows.productName
      identifier = $profile.windows.identifier
      build = [ordered]@{
        frontendDist = $assetsDir
      }
      bundle = $bundleOverride
      plugins = [ordered]@{
        updater = [ordered]@{
          pubkey = $profile.windows.updaterPubkey
          endpoints = @(
            ('https://github.com/' + $profile.windows.githubRepo + '/releases/latest/download/latest.json')
          )
        }
      }
    }
    $overrideDir = Join-Path $workspace 'dist'
    New-Item -ItemType Directory -Path $overrideDir -Force | Out-Null
    $overridePath = Join-Path $overrideDir ("tauri-override-$slug.json")
    [IO.File]::WriteAllText($overridePath, ($override | ConvertTo-Json -Depth 8) + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
    $tauriArgs += @('--config', $overridePath)
  }

  & pnpm.cmd @tauriArgs
  if ($LASTEXITCODE -ne 0) { throw 'Falló la compilación del instalador Windows.' }
} finally {
  if ($overridePath -and (Test-Path -LiteralPath $overridePath)) {
    Remove-Item -LiteralPath $overridePath -Force -ErrorAction SilentlyContinue
  }
}

& node.exe scripts/build-windows.mjs --verify
if ($LASTEXITCODE -ne 0) { throw 'El paquete cambió durante la compilación.' }

$version = $tauriBase.version
$productName = $profile.windows.productName
$installerName = $productName + '_' + $version + '_x64-setup.exe'
$installer = Join-Path $workspace ('src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/' + $installerName)
$signature = $installer + '.sig'
$releaseDirectory = if ($isDefault) {
  Join-Path $workspace 'dist/releases'
} else {
  Join-Path $workspace ("dist/releases/$slug")
}
New-Item -ItemType Directory -Path $releaseDirectory -Force | Out-Null
$deliveryName = $profile.windows.installerPrefix + '-' + $version + '-windows-x64-setup.exe'
$delivery = Join-Path $releaseDirectory $deliveryName
Copy-Item -LiteralPath $installer -Destination $delivery -Force
$hash = (Get-FileHash -LiteralPath $delivery -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText((Join-Path $releaseDirectory 'SHA256.txt'), $hash + '  ' + $deliveryName + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $signature) {
  $deliverySig = $delivery + '.sig'
  Copy-Item -LiteralPath $signature -Destination $deliverySig -Force
  $sigContent = [IO.File]::ReadAllText($deliverySig).Trim()
  $tag = $profile.windows.releaseTagPrefix + $version
  $manifest = [ordered]@{
    version = $version
    notes = ('Actualización automática de ' + $profile.brand.name + ' para Windows.')
    pub_date = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = [ordered]@{
      'windows-x86_64' = [ordered]@{
        signature = $sigContent
        url = 'https://github.com/' + $profile.windows.githubRepo + '/releases/download/' + $tag + '/' + $deliveryName
      }
    }
  } | ConvertTo-Json -Depth 5
  [IO.File]::WriteAllText((Join-Path $releaseDirectory 'latest.json'), $manifest + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
  Write-Output ('Manifiesto updater: ' + (Join-Path $releaseDirectory 'latest.json'))
}
Write-Output ('Cliente: ' + $slug + ' (' + $profile.brand.name + ')')
Write-Output ('Instalador: ' + $delivery)
Write-Output ('SHA-256: ' + $hash)
