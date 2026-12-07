# Startup benchmark

Audio capture ready is the primary startup metric. It measures the time until a bare `record` command records system audio.

The measurement starts at the first instruction in `main`. It stops after these actions are complete:

1. The MP3 writer opens.
2. The session PCM cache opens.
3. The WASAPI loopback client starts.
4. The audio worker sends `AudioEvent::Started`.

The TUI changes from `STARTING` to `RECORDING` at this boundary.

The benchmark starts the capture probe without command-line arguments. It includes the default session setup and the fast argument path.

The CLI process metric measures `record --version`. This metric includes Windows process creation and PowerShell measurement time.

## Reference result

The test used a release build, 3 warmup runs, and 30 measured runs. The test date was 2026-12-07.

| Environment | Metric | Median | Minimum | Budget |
|---|---|---:|---:|---:|
| Windows 11 Pro N build 26300, Ryzen 5 5600X | Audio capture ready | 33.83 ms | 32.91 ms | 100 ms |
| Windows 11 Pro N build 26300, Ryzen 5 5600X | CLI process | 12.45 ms | 12.01 ms | 50 ms |

The release executable of that test was 6,278,144 bytes (5.99 MiB). These results apply to the reference computer. Results on other computers can be different.

## Desktop startup

`scripts\benchmark-desktop-startup.ps1` starts the release `record-desktop.exe` with `RECORD_STARTUP_TRACE` set, waits for the interactive home screen, and ends the process. With the variable set, the program writes one `stage=milliseconds` line per stage, measured from the creation of the process (`GetProcessTimes`), and it skips the single-instance check so that it can run beside an installed copy. Without the variable the program writes nothing.

| Stage | Before | After |
|---|---:|---:|
| Tauri setup starts | 283.8 ms | 15.7 ms |
| WebView2 window created | (before setup) | 283.3 ms |
| Setup done | 315.7 ms | 289.1 ms |
| Page load starts | 326.5 ms | 297.8 ms |
| Script runs | 366.5 ms | 336.4 ms |
| First frame painted | 440.4 ms | 430.0 ms |
| Window shown | 315.6 ms, empty | 434.0 ms, painted |
| Home interactive | 473.3 ms | 467.0 ms |

Medians of 30 runs after 3 warmup runs, 2026-12-07, Windows 11 Pro N build 26300, Ryzen 5 5600X, WebView2 158. The main window is now created in setup with fewer WebView2 features while the settings and the capture thread load on another thread, and it shows with its first painted frame (1.5 s fallback). WebView2 itself, about 270 ms, is most of the time.

`scripts\benchmark-desktop-open.ps1` measures "open" when the program already runs in the tray (`--hidden`, as at sign-in): the window was built and loaded while hidden, so a second start only shows it. Median 8.8 ms over 10 runs; the hidden program and its WebView2 processes use about 396 MiB working set.

## Executable size

These are the sizes of a release build for `x86_64-pc-windows-msvc` on 2026-12-07 (fat LTO, one codegen unit, stripped):

| File | Bytes | Size |
|---|---:|---:|
| `record.exe` | 6,278,144 | 5.99 MiB |
| `record-desktop.exe` | 17,266,688 | 16.47 MiB |

`record-desktop.exe` draws its window with the WebView2 of Windows. With the GNU toolchain it also needs the 160 KB `WebView2Loader.dll` beside it.

## Run the benchmark

Use this command:

```powershell
.\scripts\benchmark-startup.ps1 -Runs 30 -Enforce
```

The `-Enforce` option applies the two budgets in the table. Run this test on a local computer with a playback endpoint.

Do not use a shared CI runner for startup limits. Runner load is not stable, and a playback endpoint is not always available.
