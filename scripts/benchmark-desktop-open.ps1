[CmdletBinding()]
param(
    [ValidateRange(1, 200)]
    [int] $Runs = 10,
    [string] $Binary
)

# Measures how long "open" takes when record-desktop already runs in the
# tray (started with --hidden, as at sign-in): a second start asks the first
# copy to show its window, which was built and loaded while hidden.
# Each run starts a fresh tray copy and ends it. Do not run this while
# another copy of record-desktop runs.

$ErrorActionPreference = "Stop"
$repositoryRoot = Split-Path -Parent $PSScriptRoot
if (-not $Binary) { $Binary = Join-Path $repositoryRoot "target\release\record-desktop.exe" }
if (Get-Process record-desktop -ErrorAction SilentlyContinue) { throw "Close record-desktop first." }

function Get-Median([double[]] $Values) {
    $sorted = @($Values | Sort-Object)
    $middle = [Math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2) { return $sorted[$middle] }
    return ($sorted[$middle - 1] + $sorted[$middle]) / 2
}

$times = [Collections.Generic.List[double]]::new()
$memory = 0
foreach ($run in 1..$Runs) {
    $tray = Start-Process -FilePath $Binary -ArgumentList "--hidden" -PassThru
    try {
        Start-Sleep -Seconds 4
        if ($run -eq 1) {
            $webviews = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
                Where-Object { $_.CommandLine -match 'io\.github\.irbto\.record' }
            $memory = (Get-Process -Id $tray.Id).WorkingSet64 + ($webviews | Measure-Object -Property WorkingSetSize -Sum).Sum
        }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        Start-Process -FilePath $Binary | Out-Null
        while ($true) {
            $tray.Refresh()
            if ($tray.MainWindowHandle -ne [IntPtr]::Zero) { break }
            if ($clock.ElapsedMilliseconds -gt 10000) { throw "The window did not show (run $run)." }
            Start-Sleep -Milliseconds 1
        }
        $times.Add($clock.Elapsed.TotalMilliseconds)
    } finally {
        Stop-Process -Id $tray.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
}
"Open from tray: median {0:N1} ms, min {1:N1} ms ({2} runs)" -f (Get-Median $times.ToArray()), ($times | Measure-Object -Minimum).Minimum, $Runs
"Working set while hidden, with its WebView2 processes: {0:N0} MiB" -f ($memory / 1MB)
