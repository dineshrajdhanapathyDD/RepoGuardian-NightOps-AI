# Overnight watchdog for RepoGuardian - NightOps AI.
# Usage: powershell -File scripts/run-night.ps1 -Hours 7 -Tag night-run
# Restarts the shift process when it exits non-zero, logging every restart.
# A shift that completes (exit 0) ends the watchdog; it is never restarted.
param(
    [double]$Hours = 7,
    [string]$Tag = 'night-run',
    [int]$MaxRestarts = 5
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$nodeVersion = (& node -v)
if (-not ($nodeVersion -match '^v(\d+)\.(\d+)')) {
    Write-Output "night watchdog: cannot read node version ('$nodeVersion')"
    exit 2
}
$nodeMajor = [int]$Matches[1]; $nodeMinor = [int]$Matches[2]
if (($nodeMajor -lt 22) -or ($nodeMajor -eq 22 -and $nodeMinor -lt 18)) {
    Write-Output "night watchdog: node $nodeVersion is older than 22.18"
    exit 2
}
if (-not (Test-Path '.env')) {
    Write-Output 'night watchdog: .env is missing; copy .env.example and fill it first'
    exit 2
}

$runsDir = Join-Path 'runs' $Tag
New-Item -ItemType Directory -Force $runsDir | Out-Null
$watchdogLog = Join-Path $runsDir 'watchdog.jsonl'

Write-Output 'night watchdog reminders: keep the machine plugged in and awake (sleep is disabled in Windows power settings).'
Write-Output "night watchdog: starting a ${Hours}-hour shift tagged $Tag"

$attempt = 0
while ($true) {
    $attempt++
    $env:SHIFT_DURATION_HOURS = [string]$Hours
    $out = Join-Path $runsDir ("shift-{0}.out.txt" -f $attempt)
    $err = Join-Path $runsDir ("shift-{0}.err.txt" -f $attempt)

    # cmd /c runs node to completion and sets $LASTEXITCODE reliably,
    # unlike Start-Process, which left ExitCode null on Windows PowerShell 5.1.
    $started = (Get-Date).ToUniversalTime().ToString('o')
    cmd /c "node --disable-warning=ExperimentalWarning src/cli.ts shift > `"$out`" 2> `"$err`""
    $exit = $LASTEXITCODE

    $line = @{
        ts      = $started
        endedAt = (Get-Date).ToUniversalTime().ToString('o')
        attempt = $attempt
        exit    = $exit
        hours   = $Hours
    } | ConvertTo-Json -Compress
    Add-Content -Path $watchdogLog -Value $line
    Write-Output ("night watchdog: attempt {0} exited {1}" -f $attempt, $exit)

    if ($exit -eq 0) { break }
    if ($attempt -gt $MaxRestarts) {
        Write-Output ("night watchdog: giving up after {0} attempts" -f $attempt)
        exit 1
    }
    Start-Sleep -Seconds 30
}
Write-Output "night watchdog: shift finished; logs in $runsDir"
exit 0
