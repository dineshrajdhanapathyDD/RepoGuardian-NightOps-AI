# Pull-the-plug drill for RepoGuardian - NightOps AI.
# Waits until a repair step is running, then hard-kills the single shift process.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('fix', 'publish', 'await_sonar', 'mark_ready', 'prepare')]
    [string]$At,

    [string]$StateDir = './state',
    [int]$TimeoutSeconds = 300
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$dbPath = Join-Path $StateDir 'nightops.db'
if (-not (Test-Path $dbPath)) {
    Write-Output "pull-the-plug: no database at $dbPath"
    exit 3
}

$query = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const rows = db.prepare(
  'SELECT s.node_id AS node, s.status AS status, s.started_at AS started FROM steps s ' +
  'JOIN attempts a ON a.id = s.attempt_id ORDER BY s.started_at DESC LIMIT 30'
).all();
console.log(JSON.stringify(rows));
'@

$matched = $null
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    $tmp = Join-Path $env:TEMP ('plug-' + [guid]::NewGuid().ToString('N') + '.cjs')
    Set-Content -Path $tmp -Value $query -Encoding UTF8
    $rowsJson = & node $tmp $dbPath
    Remove-Item $tmp -ErrorAction SilentlyContinue
    $rows = @()
    try { $rows = $rowsJson | ConvertFrom-Json } catch { $rows = @() }
    $hit = @($rows | Where-Object { $_.node -like "*$At*" -and $_.status -eq 'running' } | Select-Object -First 1)
    if ($hit.Count -gt 0) { $matched = $hit[0]; break }
    Start-Sleep -Seconds 5
}

if (-not $matched) {
    Write-Output "pull-the-plug: timed out waiting for a running '$At' step"
    exit 3
}

$procs = @(Get-CimInstance Win32_Process |
    Where-Object { $_.Name -like 'node*' -and $_.CommandLine -match 'src/cli\.ts' -and $_.CommandLine -match 'shift' })
if ($procs.Count -eq 0) {
    Write-Output 'pull-the-plug: no shift process found (it may have exited)'
    exit 3
}
if ($procs.Count -gt 1) {
    Write-Output ("pull-the-plug: {0} shift processes found; refusing to kill" -f $procs.Count)
    exit 4
}

$pid = $procs[0].ProcessId
& taskkill /PID $pid /T /F | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString('o')
Write-Output ("pull-the-plug: killed pid {0} during step {1} at {2}" -f $pid, $matched.node, $stamp)
Write-Output 'pull-the-plug: restart the shift now; recovery will resume from the checkpoint.'
exit 0
