# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/).

## [1.0.0] - 2026-12-08

First public release.

### Added

- `MacOSify.ps1` - a single-file WinForms app (GUI and CLI) that applies a
  macOS Sonoma look to Windows 10/11:
  - bundled 3840x2160 Sonoma gradient wallpaper, applied with the 10/0 fill
    style so it is not stretched,
  - dark mode, transparency and the macOS blue `#0A84FF` accent written in the
    ABGR order Windows actually stores (`0x00FF840A`),
  - centred taskbar with Widgets, Chat and Task View hidden and search as an
    icon,
  - Seven modules, five on by default: `core`, `taskbar`, `seelen`,
    `translucenttb`, `mica`, plus optional `powertoys` and `windhawk`.
- Non-destructive backup: the current wallpaper and the previous value, kind and
  existence of every registry value about to be written are stored in
  `%LOCALAPPDATA%\macOSify\state.json` before the first change.
- Restore that replays the backup in reverse - packages uninstalled, values
  written back with their original type, values that did not exist deleted
  rather than zeroed, created keys removed, original wallpaper and fit style
  restored, `state.json` cleared. Running it twice is harmless.
- Module isolation: a failing `winget` package, a missing wallpaper asset, a
  missing WebView2 runtime or a declined elevation prompt each produce one
  readable message and never abort the other modules.
- Optional System Restore checkpoint before applying, with a warning-only path
  when System Restore is disabled.
- Optional desktop shortcut (`Launch.cmd`), created only when asked and removed
  on restore.
- `Launch.cmd` and `Uninstall.cmd` launchers that keep the window open, prefer
  PowerShell 7 when present, and return meaningful exit codes.
- Version check against the GitHub releases API, run on a timer after the
  window appears so a slow or offline network never delays startup.
- A dependency-free test harness (`node tests/run-tests.js`) with a PowerShell
  lexer, parser and evaluator plus an in-memory registry, file system, `winget`
  and Explorer, covering 78 checks including an exact apply/restore round trip.

[1.0.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.0.0
