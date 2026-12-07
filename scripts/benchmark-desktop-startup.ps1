[CmdletBinding()]
param(
    [ValidateRange(1, 500)]
    [int] $Runs = 30,
    [ValidateRange(0, 50)]
    [int] $Warmup = 3,
    [ValidateRange(1000, 120000)]
    [int] $TimeoutMs = 20000,
    [string] $Binary,
    [switch] $NoBuild
)

# Launches the release record-desktop with RECORD_STARTUP_TRACE, waits until
# the interface reports that the home screen is interactive, and closes it.
# Each stage is measured from the creation of the process. The first
# measured run after the warmup-free start is the cold-ish run; the medians
# are of the warm runs.

$ErrorActionPreference = "Stop"
$repositoryRoot = Split-Path -Parent $PSScriptRoot
if (-not $Binary) { $Binary = Join-Path $repositoryRoot "target\release\record-desktop.exe" }

if (-not $NoBuild) {
    Push-Location -LiteralPath (Join-Path $repositoryRoot "crates\record-desktop\ui")
    try {
        $ErrorActionPreference = "Continue"
        & npm run build | Out-Null
        $code = $LASTEXITCODE
        $ErrorActionPreference = "Stop"
        if ($code -ne 0) { throw "Interface build failed." }
    } finally { Pop-Location }
    $ErrorActionPreference = "Continue"
    & cargo build --release --locked -p record-desktop 2>&1 | Out-Null
    $code = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($code -ne 0) { throw "Release build failed." }
}
if (-not (Test-Path -LiteralPath $Binary)) { throw "Release binary not found at $Binary." }

$stages = @(
    "rust_main", "setup_start", "webview_created", "setup_done", "page_started", "window_shown",
    "ui_script", "ui_shell", "ui_first_paint", "page_finished", "ui_interactive"
)
$trace = Join-Path ([IO.Path]::GetTempPath()) "record-desktop-trace-$([guid]::NewGuid().ToString('N')).txt"

function Get-Median([double[]] $Values) {
    $sorted = @($Values | Sort-Object)
    if (-not $sorted.Count) { return [double]::NaN }
    $middle = [Math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2) { return $sorted[$middle] }
    return ($sorted[$middle - 1] + $sorted[$middle]) / 2
}

function Invoke-Launch {
    if (Test-Path -LiteralPath $trace) { Remove-Item -LiteralPath $trace -Force }
    $previous = $env:RECORD_STARTUP_TRACE
    $env:RECORD_STARTUP_TRACE = $trace
    try {
        $process = Start-Process -FilePath $Binary -PassThru
    } finally {
        if ($null -eq $previous) { Remove-Item Env:RECORD_STARTUP_TRACE -ErrorAction SilentlyContinue }
        else { $env:RECORD_STARTUP_TRACE = $previous }
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $values = @{}
    try {
        while ($clock.ElapsedMilliseconds -lt $TimeoutMs) {
            if (Test-Path -LiteralPath $trace) {
                # The program may be writing the file at this moment.
                try { $lines = [IO.File]::ReadAllLines($trace) } catch { $lines = @() }
                foreach ($line in $lines) {
                    if ($line -match '^([a-z_]+)=([0-9.]+)$') { $values[$Matches[1]] = [double] $Matches[2] }
                }
                if ($values.ContainsKey("ui_interactive") -and $values.ContainsKey("window_shown")) { break }
            }
            if ($process.HasExited) { throw "record-desktop exited during startup." }
            Start-Sleep -Milliseconds 20
        }
        if (-not $values.ContainsKey("ui_interactive")) { throw "record-desktop did not report an interactive home screen." }
    } finally {
        # The window hides to the tray on close, so the process is ended.
        if (-not $process.HasExited) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
            $process.WaitForExit(5000) | Out-Null
        }
        # The WebView2 browser processes of the program end with it.
        Start-Sleep -Milliseconds 400
    }
    return $values
}

try {
    $cold = Invoke-Launch
    1..$Warmup | ForEach-Object { $null = Invoke-Launch }
    $warm = @{}
    foreach ($stage in $stages) { $warm[$stage] = [Collections.Generic.List[double]]::new() }
    1..$Runs | ForEach-Object {
        $values = Invoke-Launch
        foreach ($stage in $stages) { if ($values.ContainsKey($stage)) { $warm[$stage].Add($values[$stage]) } }
    }
    $stages | ForEach-Object {
        $list = $warm[$_]
        [pscustomobject]@{
            Stage = $_
            FirstRunMs = if ($cold.ContainsKey($_)) { [Math]::Round($cold[$_], 1) } else { $null }
            MedianMs = [Math]::Round((Get-Median $list.ToArray()), 1)
            MinMs = if ($list.Count) { [Math]::Round(($list | Measure-Object -Minimum).Minimum, 1) } else { $null }
            MaxMs = if ($list.Count) { [Math]::Round(($list | Measure-Object -Maximum).Maximum, 1) } else { $null }
        }
    } | Format-Table -AutoSize
    $size = (Get-Item -LiteralPath $Binary).Length
    "record-desktop.exe: {0:N0} bytes ({1:N2} MiB), {2} runs after {3} warmup runs" -f $size, ($size / 1MB), $Runs, $Warmup
} finally {
    if (Test-Path -LiteralPath $trace) { Remove-Item -LiteralPath $trace -Force }
}
