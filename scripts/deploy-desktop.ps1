param(
    [Parameter(Mandatory)][string]$ReleaseDirectory,
    [Parameter(Mandatory)][string]$DevSpaceBuild,
    [string]$ManagedRoot = 'D:\DevCodex Desktop'
)
$ErrorActionPreference = 'Stop'
$release = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$root = (Resolve-Path -LiteralPath $ManagedRoot).Path
$desktop = Join-Path $release 'desktop'
$package = Join-Path $release 'waishnav-devspace-1.0.7.tgz'
if (!(Test-Path -LiteralPath (Join-Path $desktop 'DevCodex.Desktop.dll')) -or !(Test-Path -LiteralPath $package)) {
    throw 'Release must contain desktop/ and waishnav-devspace-1.0.7.tgz.'
}
if (!(Test-Path -LiteralPath (Join-Path $root 'managed-layout.json'))) { throw 'Managed installation marker is missing.' }
if (Get-Process -Name DevCodex.Desktop -ErrorAction SilentlyContinue) { throw 'Exit Desktop from its tray menu before updating.' }
$settings = Get-Content -LiteralPath (Join-Path $root 'data\desktop\settings.json') -Raw | ConvertFrom-Json
$target = Join-Path $root 'components\devcodex\node_modules\@waishnav\devspace'
if ([IO.Path]::GetFullPath($settings.DevCodexRoot) -ne $target) { throw 'Configured DevSpace path differs from the managed target.' }
$legacyMobile = Join-Path $root 'components\codex-mobile'
$retireMobile = Test-Path -LiteralPath $legacyMobile -PathType Container
if ($retireMobile) {
    $legacyItem = Get-Item -LiteralPath $legacyMobile
    if ($legacyItem.FullName -ne $legacyMobile -or ($legacyItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The old Pocket component is not a regular directory in the managed installation.'
    }
    $legacyProcesses = @(Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -like "$legacyMobile\*" -or
            ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$legacyMobile\*")
    })
    if ($legacyProcesses.Count) { throw 'The installed Pocket component is still in use. Stop it before retiring its files.' }
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $root "backups\$stamp"
$stage = Join-Path $root "packages\staging-$stamp"
New-Item -ItemType Directory -Path $backup,$stage -Force | Out-Null
& tar -xzf $package -C $stage
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath (Join-Path $stage 'package\dist\cli.js'))) { throw 'DevSpace package extraction failed.' }
# Stop a surviving DevSpace listener only when its recorded identity matches.
$listener = @(Get-NetTCPConnection -LocalPort 7676 -State Listen -ErrorAction SilentlyContinue)
if ($listener.Count -gt 0) {
    $registry = Get-Content -LiteralPath (Join-Path $root 'data\desktop\managed-processes.json') -Raw | ConvertFrom-Json
    $record = $registry.DevCodex
    $service = Get-Process -Id $record.ProcessId -ErrorAction Stop
    $recordedStart = [DateTimeOffset]$record.StartTimeUtc
    if (@($listener.OwningProcess | Select-Object -Unique).Count -ne 1 -or $listener[0].OwningProcess -ne $service.Id -or
        $service.Path -ne $record.ExecutablePath -or
        [Math]::Abs(($service.StartTime.ToUniversalTime() - $recordedStart.UtcDateTime).TotalSeconds) -gt 1) {
        throw 'DevSpace listener ownership could not be confirmed; no service was stopped.'
    }
    Write-Output "Stopping managed DevSpace PID $($service.Id) for update."
    Stop-Process -Id $service.Id
    $service.WaitForExit()
}
Write-Output "Backing up installed files to $backup"
Get-ChildItem -LiteralPath $root -Filter 'DevCodex.Desktop.*' -File | Copy-Item -Destination $backup
Copy-Item -LiteralPath (Join-Path $root 'component-manifest.json') -Destination $backup
Move-Item -LiteralPath $target -Destination (Join-Path $backup 'devspace')
Move-Item -LiteralPath (Join-Path $stage 'package') -Destination $target
Get-ChildItem -LiteralPath $desktop -Filter 'DevCodex.Desktop.*' -File | Copy-Item -Destination $root -Force
if ($retireMobile) {
    Move-Item -LiteralPath $legacyMobile -Destination (Join-Path $backup 'codex-mobile')
}
$version = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $root 'DevCodex.Desktop.dll')).ProductVersion
$manifestPath = Join-Path $root 'component-manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$manifest.PSObject.Properties.Remove('codexMobileVersion')
if ($manifest.paths) { $manifest.paths.PSObject.Properties.Remove('mobile') }
$manifest | Add-Member -NotePropertyName desktopBuild -NotePropertyValue $version -Force
$manifest | Add-Member -NotePropertyName devspaceBuild -NotePropertyValue $DevSpaceBuild -Force
$manifest | Add-Member -NotePropertyName deployedAt -NotePropertyValue ([DateTimeOffset]::Now.ToString('o')) -Force
$manifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $manifestPath -Encoding utf8
Write-Output "Installed $version. Backup: $backup"
Write-Output "Start: $(Join-Path $root 'DevCodex.Desktop.exe')"
