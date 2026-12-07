# record

> System audio to MP3, the screen to MP4, and HDR-correct screenshots on Windows. Native code, one small executable, no FFmpeg.

[![License: MIT](https://img.shields.io/badge/license-MIT-7c3aed.svg)](LICENSE)
[![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-06b6d4.svg)](#platform)

| Benchmark | Result |
|---|---:|
| `record` to active audio capture | **26.76 ms** median |
| `record --version` | **12.64 ms** median |
| `record.exe`, the terminal program | **5.20 MiB** |
| `record-desktop.exe`, the window with tray and editors | **9.37 MiB** |

[![A short tour of record-desktop: 3D transform, scenes, and the audio editor](docs/media/teaser.webp)](docs/media/record-tour.mp4)

Watch the [36-second tour](docs/media/record-tour.mp4) (MP4).

## Features

The pictures and clips show the desktop window with its built-in demo. The pointer in the clips is drawn by the capture script.

| | |
|---|---|
| ![The home screen: record audio, record video, screenshot, recent files, and global hotkeys](docs/media/home.png) | ![The audio editor with a selection on a stereo recording, and the mixer below](docs/media/audio.png) |
| **Home.** Start a recording or a screenshot, open recent files, and see the global hotkeys. | **Audio editor.** Tracks, selections, effects, and a mixer of devices and programs. |
| ![The video editor: viewer, inspector, and three clips on the timeline](docs/media/video-editor.png) | ![The live viewer with the picture source and its window layers](docs/media/live-sources.png) |
| **Video editor.** Viewer, inspector, media pool, and a timeline with thumbnails. | **Live sources.** The display and each open window, with a switch to record a window alone. |
| ![Two scenes with a Slide left transition, and the layers of the scene](docs/media/live-scenes.png) | ![The viewer in 3D transform mode: a tilted and turned clip with the orbit gizmo](docs/media/viewer-3d.png) |
| **Scenes and layers.** OBS-style scenes, transitions, and layers from front to back. | **3D transform.** Tilt, turn, roll, and depth on the viewer, with keyframes. |
| ![The Pan/Crop editor: a rotated clip, the 3D gizmo, and keyframe lanes](docs/media/clip-editor-3d.png) | ![The History panel with a picture for every step](docs/media/history.png) |
| **Crop and Transform editor.** Crop, frame, 3D gizmo, masks, and keyframes for one clip. | **History.** Every edit as a step with a picture. Click one to go back to it. |
| ![The Export dialog with presets for Discord, YouTube, TikTok, Instagram, Facebook, and X](docs/media/export.png) | ![The screenshot editor with a box, an arrow, and step markers](docs/media/image-editor.png) |
| **Export.** Presets for each platform, with the file size before you start. | **Screenshot editor.** Boxes, arrows, text, step markers, redaction, and crop. |
| ![The Key binds dialog with global hotkeys and commands](docs/media/key-binds.png) | ![The audio workspace in Edit layout mode](docs/media/edit-layout.png) |
| **Key binds.** Press F1 to see and change every key. | **Edit layout.** Drag panels to dock them, put them in tabs, or float them. |

### In motion

| | |
|---|---|
| ![Dragging the 3D gizmo on the viewer, then in the Pan/Crop editor](docs/media/3d-transform.webp) | ![Adding a scene, hiding layers, and switching scenes with slide and zoom transitions](docs/media/scenes.webp) |
| **3D transform.** Drag inside the gizmo to tilt and turn, and drag the ring to roll. | **Scene switching.** Each switch plays the chosen transition. |
| ![Switching on window layers, then hiding and showing them with the eye buttons](docs/media/split-windows.webp) | ![Zooming the timeline past one frame, then Alt-dragging a clip between frames](docs/media/timeline-subframe.webp) |
| **Split-out windows.** Record windows alone, and hide them from the picture. | **Sub-frame timeline.** Zoom in past one frame. Alt-drag puts a clip between frames. |
| ![Making edits, then clicking History steps to go back and forward](docs/media/history.webp) | ![A Fade Out on a selection, then floating the Spectrum panel in Edit layout](docs/media/audio-effect-layout.webp) |
| **Visual history.** Go back to any step and return. | **Audio effects and layout.** Apply an effect to a selection, then move a panel. |
| ![Picking export presets: YouTube, TikTok, Instagram, Master, and Discord](docs/media/export.webp) | |
| **Export dialog.** Each preset shows its size, rate, and estimated file size. | |

The capture scripts and the Remotion tour are in [docs/media-tools](docs/media-tools).

## Benchmarks

### Startup

The clock starts at the first instruction of `main`. It stops when the MP3 writer is open and WASAPI loopback capture runs. `RECORDING` appears only after that point.

| Metric | Median | Minimum | Budget |
|---|---:|---:|---:|
| Audio capture ready | 26.76 ms | 22.60 ms | 100 ms |
| CLI process | 12.64 ms | 11.25 ms | 50 ms |

Release build, 3 warmup runs, 30 measured runs, Windows 11 Pro N build 26200, AMD Ryzen 5 5600X, 2026-08-20. Run it on your computer:

```powershell
.\scripts\benchmark-startup.ps1 -Runs 30 -Enforce
```

### Size

| File | Bytes | Size |
|---|---:|---:|
| `record.exe` | 5,453,824 | 5.20 MiB |
| `record-desktop.exe` | 9,821,696 | 9.37 MiB |

Release profile, `x86_64-pc-windows-gnu`, 2026-11-16. `record.exe` needs no other file. `record-desktop.exe` uses the WebView2 that Windows 11 includes.

The [benchmark notes](benchmarks/README.md) define each metric.

## Screens

| System audio | Video editor |
|---|---|
| ![Recording system audio: left and right scopes, spectrum, levels, and a named clip](assets/desktop-audio.png) | ![The video editor: range on the timeline, fades, and crop](assets/desktop-editor.png) |

| Screenshot | Terminal |
|---|---|
| ![The screenshot screen: capture modes, after-capture switches, preview, and history](assets/desktop-screenshot.png) | ![record in Windows Terminal with live stereo waveforms, level meters, and a spectrum](assets/record-tui.png) |

The desktop pictures show the interface with its built-in demo signal.

## Install

```powershell
irm https://raw.githubusercontent.com/irbto/record/main/install.ps1 | iex
```

This installs `record.exe` to `%LOCALAPPDATA%\Programs\record` and adds it to `PATH`. You can also download [record.exe](https://github.com/irbto/record/releases/latest/download/record.exe) and run it from any folder.

The desktop program builds from source:

```powershell
git clone https://github.com/irbto/record
cd record
.\scripts\build-install.ps1
```

## Use

| Command | Result |
|---|---|
| `record` | System audio to MP3, 320 kbps. Session folder with parts and named clips |
| `record video` | One monitor and system audio to H.264/AAC MP4, then the clip editor |
| `record screenshot` | Region, window, monitor, or all screens. Annotate, copy, save, upload |
| `record screenshot --tray` | Screenshot hotkeys from the notification area |
| `record-desktop` | All of it in one window with a tray icon |

Screenshots of HDR monitors keep the colors that you see. Files save as PNG, JPEG, WebP, BMP, GIF, or TIFF. Uploads use any ShareX custom uploader file.

## Documentation

- [Guide](docs/guide.md): every command, key, and setting
- [Architecture](docs/architecture.md)
- [Benchmark notes](benchmarks/README.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)

## Platform

Windows 10 and Windows 11. System audio is the shared-mode mix of the default playback device. Microphone input, exclusive-mode streams, and protected media are not part of it.

## Demo media credits

The clips and pictures use these files from Wikimedia Commons in the demo:

| File | Author | Licence |
|---|---|---|
| [Geese-1280669, Dingle Peninsula](https://commons.wikimedia.org/wiki/File:Geese-1280669,_Dingle_Peninsula,_Co._Kerry,_Ireland.webm) | Maoileann | CC BY-SA 4.0 |
| [Video of Sandhill Cranes Feeding](https://commons.wikimedia.org/wiki/File:Video_of_Sandhill_Cranes_Feeding_(6861065102).webm) | USFWS Mountain Prairie | Public domain |
| [#TravelTuesday with My Public Lands](https://commons.wikimedia.org/wiki/File:-TravelTuesday_with_My_Public_Lands_(23825649569).webm) | Bureau of Land Management | Public domain |
| [Gymnopedie No. 1](https://commons.wikimedia.org/wiki/File:Gymnopedie_No._1..ogg) | Teknopazzo | CC0 |
| [Example.ogg](https://commons.wikimedia.org/wiki/File:Example.ogg) | JesseW | CC BY-SA 3.0 |
| [Sunflower from Silesia2](https://commons.wikimedia.org/wiki/File:Sunflower_from_Silesia2.jpg) | Pudelek (edit by Yzmo) | CC BY-SA 3.0 |
| [Moon Earth Comparison](https://commons.wikimedia.org/wiki/File:Moon_Earth_Comparison.png) | NASA | Public domain |

[MIT License](LICENSE)
