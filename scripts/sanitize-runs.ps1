# Sanitize run evidence before committing it to the public repository.

param(
    [string]$RunsDir = './runs',
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if (-not (Test-Path $RunsDir)) {
    Write-Output "sanitize-runs: nothing at $RunsDir"
    exit 0
}

$patterns = @(
    @{ rx = '(github_pat_|ghp_|gho_|ghs_|squ_|sqa_|sqp_)[A-Za-z0-9_]{10,}'; repl = '<redacted-token>' },
    @{ rx = 'AKIA[0-9A-Z]{16}'; repl = '<redacted-key>' },
    @{ rx = '466742534146'; repl = '111122223333' },
    @{ rx = '(?i)Users[\\/]+[A-Za-z0-9_.\-]+'; repl = 'Users/USER' },
    @{ rx = '[A-Za-z0-9._%+\-]+@(gmail|outlook|hotmail|yahoo)\.com'; repl = 'redacted@example.invalid' }
)

$files = Get-ChildItem -Path $RunsDir -Recurse -File -Include *.jsonl, *.md, *.txt, *.json
foreach ($f in $files) {
    $text = [IO.File]::ReadAllText($f.FullName)
    $changed = 0
    foreach ($p in $patterns) {
        $next = [regex]::Replace($text, $p.rx, $p.repl)
        if ($next -ne $text) { $changed++ }
        $text = $next
    }
    if ($changed -gt 0) {
        Write-Output ("sanitize-runs: {0} -> {1} pattern group(s) applied" -f $f.FullName.Replace((Get-Location).Path + '\', ''), $changed)
        if (-not $WhatIf) {
            $tmp = "$($f.FullName).tmp"
            [IO.File]::WriteAllText($tmp, $text, [Text.UTF8Encoding]::new($false))
            Move-Item -Force $tmp $f.FullName
        }
    }
}
Write-Output 'sanitize-runs: done'
