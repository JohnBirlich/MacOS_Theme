# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/).

## [1.2.0] - 2026-12-08

### Added

- Four more interface languages: German (`lang\de.txt`), Simplified Chinese
  (`lang\zh.txt`), Japanese (`lang\ja.txt`) and Korean (`lang\ko.txt`). Six in
  total, all with the full 94-string table.
- The **EN >** badge in the window header now cycles through every shipped
  language (EN, RU, DE, ZH, JA, KO) and skips any file that is missing.
- `ConvertTo-LangCode` maps real Windows cultures onto the shipped codes -
  `zh-CN`, `zh-Hans-CN`, `zh-TW` and `zh-Hant` all resolve to Chinese, `de-AT` to
  German, and so on - with a registry fallback to `PreferredUILanguages`.
- Ten new checks: a six-language apply run, culture mapping, the cycle order, the
  badges, and a guard that no `{0}` placeholder is lost or duplicated in any
  translation.

### Fixed

- `-Language de` (or any other unsupported code) no longer silently means
  "English is broken": unknown codes fall back cleanly and are ignored.
- `Get-LangLabel` / `Get-NextLangCode` keep the window usable when a translation
  file has been deleted by hand.

## [1.1.0] - 2026-12-08

### Added

- Russian and English interface. Strings live in `lang\en.txt` and `lang\ru.txt`
  (`Key=Text`, UTF-8), so the interface is data rather than code.
- `-Language en|ru` switch; without it the Windows display language is used and
  English is the fallback.
- An **EN | RU** link in the window header that re-labels the live window -
  buttons, module list, status line - without a restart.
- Unknown or missing language files are ignored instead of failing, and a key
  missing from a translation falls back to English, so a partial translation
  never leaves a blank label.
- `Launch.cmd` and `Uninstall.cmd` switch the console to UTF-8 (chcp 65001) so
  Russian output is not mojibake.
- Eleven new tests: table format, key parity between the two languages,
  placeholder filling, fallback behaviour, a Russian apply run, and a localised
  error message.

### Changed

- Every user-facing log line, module title, dialog and console message now goes
  through the `T` helper; nothing is hard-coded English any more.
- README is bilingual (Russian first, then English).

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
  and Explorer, covering 101 checks including an exact apply/restore round trip.

[1.2.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.2.0
[1.1.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.1.0
[1.0.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.0.0
