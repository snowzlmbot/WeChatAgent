$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$config = Get-Content -LiteralPath (Join-Path $root 'config\wechatagent.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$dshPath = [string]$config.runtime.dshDesktop
if ([string]::IsNullOrWhiteSpace($dshPath)) { throw 'DSH_NOT_CONFIGURED: DSH executable path is empty. Install DSH, then select the executable and save settings.' }
if (-not (Test-Path -LiteralPath $dshPath -PathType Leaf)) { throw "DSH_NOT_CONFIGURED: DSH executable was not found or is not a file: '$dshPath'. Install DSH, then select the executable and save settings." }
$workingDirectory = Split-Path -Parent $dshPath
if ([string]::IsNullOrWhiteSpace($workingDirectory) -or -not (Test-Path -LiteralPath $workingDirectory -PathType Container)) { throw "DSH_LAUNCH_FAILED: DSH working directory was not found: '$workingDirectory' (executable: '$dshPath')." }
$previousDshHome=$env:DSH_HOME
try {
    $distributionFile=Join-Path $root 'config\distribution.json'
    $arguments=@()
    if(Test-Path -LiteralPath $distributionFile){
        $distribution=Get-Content -LiteralPath $distributionFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if($dshPath -eq $distribution.dsh -and $distribution.dshHome){
            $env:DSH_HOME=$distribution.dshHome
            $arguments=@('--user-data-dir="'+(Join-Path $distribution.dshHome 'desktop')+'"')
        }
    }
    try {
        if($arguments.Count){Start-Process -FilePath $dshPath -ArgumentList $arguments -WorkingDirectory $workingDirectory -WindowStyle Normal -ErrorAction Stop | Out-Null}
        else {Start-Process -FilePath $dshPath -WorkingDirectory $workingDirectory -WindowStyle Normal -ErrorAction Stop | Out-Null}
    } catch {
        throw "DSH_LAUNCH_FAILED: unable to start DSH '$dshPath'. $($_.Exception.Message)"
    }
} finally {$env:DSH_HOME=$previousDshHome}
Write-Output "DSH opened: $dshPath. Sign in, enable the local WeChatAgent plugin, then restart DSH from its tray menu."
