# Lists installed AI desktop apps from the Start menu as JSON:
# [{ name, appId, process }] where process is the exe name used to find its windows.
$ErrorActionPreference = 'SilentlyContinue'
$pattern = 'ChatGPT|Claude|Codex|Cursor|Windsurf'

$out = foreach ($a in (Get-StartApps | Where-Object { $_.Name -match $pattern })) {
  $exe = $null
  if ($a.AppID -match '^([^!\\]+)!(.+)$') {
    $family = $Matches[1]
    $appName = $Matches[2]
    $pkg = Get-AppxPackage | Where-Object PackageFamilyName -eq $family | Select-Object -First 1
    if ($pkg) {
      [xml]$manifest = Get-Content -LiteralPath (Join-Path $pkg.InstallLocation 'AppxManifest.xml')
      $app = $manifest.Package.Applications.Application | Where-Object Id -eq $appName | Select-Object -First 1
      if ($app) { $exe = [IO.Path]::GetFileNameWithoutExtension($app.Executable) }
    }
  } elseif ($a.AppID -match '\.exe$') {
    $exe = [IO.Path]::GetFileNameWithoutExtension($a.AppID)
  }
  [pscustomobject]@{ name = $a.Name; appId = $a.AppID; process = $exe }
}
ConvertTo-Json -InputObject @($out) -Compress
