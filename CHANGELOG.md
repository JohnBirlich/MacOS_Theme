# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/).

## [1.4.0] - 2026-12-09

The first feature release since 1.2.0: a real application, not a script window.
Everything about applying and restoring is unchanged - this release is the shell
around it.

### Added

- **`macOSify.exe -SelfTest`**: builds the real window, closes it, and reports
  each step to the console and to `%TEMP%\macosify-selftest.log`. Nothing is
  applied and no elevation is requested - this is how CI, and a user chasing a
  problem, can tell "the app runs" from "the app draws".
- **`macOSify.exe`**, built in CI by `.github/workflows/build-exe.yml` with
  [ps2exe](https://github.com/MScholtes/PS2EXE): packaged `MacOSify.ps1` with an
  icon, no console window, `-x64`, `-RequireAdmin`. Every push to `main` builds
  it; a `v*` tag also attaches `macOSify-<version>-win64.zip` (+ SHA-256) to the
  release. One code base - a second implementation could drift from the one the
  tests cover, which is the opposite of what this cycle has been about.
- **An application icon** (`assets/macosify.ico`, 16 to 256 px) and the window
  icon that goes with it.
- **A macOS-style window**: frameless with rounded corners, traffic lights that
  work (close, minimise), drag by the heading or the empty sidebar, a sidebar of
  modules with macOS switches, a description pane, a settings card, the log and a
  blue pill button for Apply.
- Windows PowerShell and the packaged exe both elevate correctly: the child of
  an elevated run gets the switches directly instead of being handed a script
  path that does not exist inside the exe.

### Changed

- The language switch rebuilds the window in the new language instead of
  relabelling every control, and keeps the module selection.
- `Ui.Subtitle` is gone (the heading carries the description now);
  `Ui.Include`, `Ui.IncludeHint` and `Ui.SelectedCount` are new, in all six
  languages.
- Release checksums are no longer committed: `macOSify-*.zip` and
  `macOSify-*.zip.sha256` are build output and are ignored now.

### Tests

- 150 checks. New: the window layout must fit the sidebar, seven rows, the log
  and both buttons without overlap; the window must be frameless, rounded,
  draggable and have working traffic lights; the `.ico` must really contain
  16/32/48/128/256 px images, which caught ImageMagick writing every entry as
  256 px.

### How the exe is proven in CI

Five checks, each of which caught a real defect while this release was being
built:

1. the package builds at all (the first version did not: `$PSScriptRoot` is
   empty inside a ps2exe package, and `Split-Path` on the command definition
   threw "Illegal characters in path" before anything ran);
2. `-extract` shows the exe contains the current script, not a stub;
3. the PE subsystem is 2 - a GUI program, so no console window flashes;
4. the icon resource can be extracted from the binary;
5. `-SelfTest` builds the window, closes it and writes `ok window shown and
   closed` - to a file, because a GUI-subsystem exe has no readable stdout and an
   early failure would otherwise sit behind a modal message box.

### Not yet verified

The exe has not been run on a real Windows 10 or 11 desktop, and no
apply/restore has happened on one. Same caveat as before, in the README.

## [1.3.7] - 2026-12-09

The three findings from the 1.3.6 review. All three were right, including one
where the suite was fouling the machine it ran on.

### Fixed

- **The PowerShell snippet in `PUSH.md` §5 was not portable.** It passed
  `--notes-file "/tmp/release-notes-$VER.md"` - a Unix path on Windows - and
  never created the file, so `gh` would fail on a machine without it. It now
  uses `Join-Path $env:TEMP` and creates the notes file when absent, with
  `--generate-notes` offered as the no-file option.
- **The suite wrote `/tmp/ruleset.json` on the machine running it**, twice, and
  cleaned up only its own directories. `cat` was not stubbed. The block now
  writes to `${TMPDIR:-/tmp}`, which is already redirected into a throwaway
  directory, `cat` is stubbed like the rest, and a check refuses any bare
  `/tmp/...` path in `PUSH.md`.

### Tests

- The Windows (no-bash) path now walks each block line by line instead of
  collecting all assignments first. A variable that is set *after* the line that
  reads it - the §7 bug moved two lines down - is caught there too, not only by
  the real shell on Ubuntu. Verified by mutation on both paths.
- Reverting `${TMPDIR:-/tmp}` to `/tmp/ruleset.json` fails the suite.
- 149 checks; no new blocks were added, two existing ones became stricter.

## [1.3.6] - 2026-12-09

`PUSH.md` is executed by the suite now. Three documentation defects came out of
writing that check - two from the review, one that the review did not see.

### Fixed

- **`PUSH.md` §7 could not run.** `git config --global user.signingkey <KEY-ID>`
  is not a placeholder in Bash: `<` and `>` are redirections, so the line reads
  from a file called `KEY-ID` and sets nothing. Useless on the one machine that
  was supposed to sign a tag. The block now lists the key first
  (`gpg --list-secret-keys --keyid-format=long`) and uses a bare word.
- **`PUSH.md` §6's ruleset block was indented inside a bullet list**, so the
  closing `JSON` never matched the heredoc and bash wrote `gh api ...` *into*
  `/tmp/ruleset.json`. The block looked correct, created nothing, and said
  nothing. The JSON and both API calls are now at column 1, with a note saying
  why they have to be.
- **The introduction said "PowerShell or Git Bash"** while every command uses
  `$(...)`, `sed` and backslash continuations. It now says Bash-compatible
  terminal, and §5 has a PowerShell 7 equivalent for the one command that needs
  a shell at all. `grep -oP` became `sed`, because BSD grep on macOS has no `-P`.

### Tests

- 149 checks. New: every `bash` block in `PUSH.md` is executed against stub
  `git`/`gh`/`zip`/`sha256sum`/`node`/`gpg`, twice - once at the repository root
  and once in a bare directory holding only the script - under `set -eu -o
  pipefail`. A variable read before it is assigned, or a line bash cannot parse,
  fails the suite. Deleting the `VER=` line from §7, as the review suggested,
  now fails it; so does re-indenting the heredoc.
- Windows runners have no bash, so there the same blocks are checked statically
  (`NAME=` before first use, no space before `=`) and the suite prints which of
  the two it did. The CI run for this release caught that: the first version of
  the check simply failed on `windows-latest`.
- Also new: the heredoc's last line must be a bare delimiter, and the required
  check in the ruleset JSON must be `ci-required`.

## [1.3.5] - 2026-12-09

Documentation and the tests that keep it honest. No behaviour changes: 1.3.5
applies and restores exactly as 1.3.4 does.

### Fixed

- **`PUSH.md` §5 and §7 no longer carry a version literal.** They said `VER=1.3.3`
  in a tree that was already 1.3.4, and §7 used `$VER` without ever setting it.
  The commands now read the version out of `MacOSify.ps1` (`grep -oP ...
  AppVersion ...`), so they cannot drift again - and a hardcoded `VER=` fails the
  suite.
- **README says plainly that no real Windows 10/11 VM has run the restore.** The
  release notes said it; the file people read first did not. Both halves now have
  a "what has not been tested yet" section that separates the interpreter suite
  and the CI smoke checks from a real machine, and asks for an issue when a real
  machine disagrees.

### Tests

- 146 checks. New: no shell block in `PUSH.md`/`README.md` may quote a version
  other than `$script:AppVersion`, and the README must carry the VM warning in
  both languages. Both fail when the stale text is put back.

### Still not done (and not engineable from here)

- Branch protection on `main`: both APIs answer `403 Resource not accessible by
  integration`. `PUSH.md` §6 has the ruleset and now names `ci-required`.
- Signed tags: no key in the sandbox, `PUSH.md` §7.
- A real apply/rollback on clean Windows 10 and 11 VMs.

## [1.3.4] - 2026-12-09

The last P2 of the 1.3.3 review, and the CI/repository housekeeping around it.

### Fixed

- **`Clear-State` stops at the first failure.** It deleted `.old`, and when that
  failed it logged the error and carried on to delete `state.json` anyway. For a
  moment the only journal on disk was the stale `.old` - and if the following
  partial-journal write also failed, that stale copy was all a later run could
  find. Now a `.old` that will not go ends the function immediately, with
  `state.json` untouched and a log line saying so.
- **A failed cleanup no longer rewrites the journal.** `Invoke-Restore` used to
  fall through to the partial-journal code path, which would have rewritten a
  complete journal into a smaller one. Since every restore step is idempotent and
  verified, replaying the complete journal is safe - and one write that is not
  made cannot fail.

### Changed

- `ci-required`: a single aggregating job at the end of the CI workflow. A matrix
  job publishes one check per cell, so a protection rule naming the job never
  matches; this job depends on all of them and carries one stable name.
- `PUSH.md` rewritten where it had drifted: the release commands use `VER=` and
  the placeholder is now the current version instead of a stale one, and the
  branch-protection section explains the matrix-vs-check-name problem, gives both
  the ruleset and the legacy API, and shows how to verify the result.
- New messages localised in all six languages (`Log.StateKeptIntact`,
  `Log.StateKeptForReplay`).

### Tests

- 144 checks. New: a locked `.old` leaves `state.json` byte-for-byte intact, the
  same with a partial-journal write that fails afterwards, the retry finishing
  once the lock is released, and a full replay of an already-restored journal
  changing nothing. Reverting the fix makes seven checks fail.

## [1.3.3] - 2026-12-09

The last P2 of the 1.3.2 review: a restore that cannot delete its own journal is
not a finished restore.

### Fixed

- **`Clear-State` deletes, verifies and refuses to lie.** The journal files were
  removed with `-ErrorAction SilentlyContinue` and nothing checked the result, so
  a locked `state.json` (or a leftover `state.json.old`) could survive while
  `Invoke-Restore` reported `Complete = $true`. The next run would then find that
  file and replay the restore it had just completed. Now `.old` is deleted first
  (while it exists, `Get-SavedState` can bring the journal back to life), both
  deletions use `-ErrorAction Stop`, both paths are re-tested, and a survivor
  makes `Clear-State` throw.
- **A failed cleanup makes the restore incomplete.** `Invoke-Restore` wraps the
  clear: if the journal cannot be removed, the result keeps `Complete = $false`,
  the reason is logged in the interface language, and the run exits `2` - the
  system is restored, but claiming success would be a lie about a file we are
  about to replay.

### Changed

- CI actions moved to `actions/checkout@v7` and `actions/setup-node@v7`; the
  Node 20 runtime warning from `setup-node@v4` is gone.
- New messages localised in all six languages (`Log.StateClearFailed`,
  `Log.StateClearFailedShort`).

### Tests

- 140 checks. New: an undeletable `state.json`, an undeletable `state.json.old`
  (and the phantom replay it would cause), `Clear-State` removing both files,
  and `Clear-State` throwing when a file survives.

## [1.3.2] - 2026-12-09

The two P2 findings of the 1.3.1 review, plus the CI and release nits. Again a
reliability release: nothing new to look at.

### Fixed

- **A crash no longer costs the journal.** `Save-State` moves the previous file
  aside (`.old`) before swapping in the new one; a power loss in that window left
  the backup on disk but `Get-SavedState` only ever looked at `state.json`. It now
  falls back to `.old` when the main file is missing **or unreadable**, puts the
  recovered copy back as `state.json`, and says so in the log. `Clear-State`
  removes the `.old` copy too, so a finished restore leaves nothing behind.
- **A partially restored run can be repeated without tripping over its own
  work.** `UninstallPackage` now treats "the package is not installed" as a
  finished step; with idempotent removal, a second restore after a partial run
  does not fail on the package the first attempt already removed. If winget
  reports success but the package is still listed, that is reported as a
  leftover instead of being believed.

### Changed

- `Unreadable` and recovery messages are localised in all six languages
  (`Log.StateRecovered`, `Log.StateRecoveryUnpersisted`, two placeholders in
  `Log.StateUnreadable`).
- CI moved to `actions/checkout@v5`, which runs on a supported Node runtime
  instead of the Node 20 one GitHub is retiring.
- `PUSH.md` documents tag signing: GitHub signs the merge commits it creates, but
  a tag pushed from a machine without a key is unsigned. The steps to sign (and
  to verify) are written down instead of promised.

### Tests

- 136 checks. New: a crash between "old journal moved aside" and "new file in
  place" (registry returns to its exact pre-theme state), a damaged
  `state.json` falling back to `.old`, a half-finished restore whose partial
  journal could not be saved (the already-removed package counts as done the
  second time), an already-absent package in the journal, and a winget that
  claims to uninstall a package it leaves installed.

## [1.3.1] - 2026-12-09

A reliability-only release: nothing new to look at, everything to trust. Every
fix here is a way the restore could still lose or mislay user data.

### Fixed

- **A journal is recognised by everything in it, not just by registry entries.**
  `Test-JournalActive` now counts values, keys, files **and packages**, and also
  treats a recorded wallpaper or desktop shortcut as an active journal. A run
  that only installed packages (`-Only seelen`, `-Only mica`, ...) writes no
  registry value at all, so the previous check said "no backup here" and the
  second apply threw the package record away - the restore then left the
  installed package behind.
- **A registry key is deleted with `DeleteSubKey` and verified, never with a
  silenced `DeleteSubKeyTree`.** The old adapter swallowed every error, so the
  restore could report a key as removed while it was still there - and the
  recursive delete would have taken any subkeys another program had added. Now
  the leaf is deleted on its own, the error is not suppressed, the absence is
  checked afterwards, and a key that has gained values or subkeys since we
  created it is left in place and reported.
- **A file the theme created is only counted as removed when it is really gone.**
  `Restore-BackedFile` used `Remove-Item -ErrorAction SilentlyContinue` and
  nothing checked the result; a locked `settings.json` could fail quietly and the
  journal was thrown away. The delete now uses `-ErrorAction Stop`, the path is
  re-tested, and a failure keeps the entry in the journal.
- **A wallpaper that cannot be put back now makes the restore incomplete.**
  `Restore-Wallpaper` returning `$false` was only added to a message list, so a
  real failure could still end with `Clear-State`. It is an error when there was
  an original wallpaper, and merely a note when there was none - "no wallpaper
  to restore" is not a failure.

### Changed

- **`Save-State` swaps the journal atomically.** The old code deleted
  `state.json` before moving the temporary file into place; a failed move left
  the user with no backup at all. It now writes the temporary file, swaps with
  `[System.IO.File]::Replace` (atomic on NTFS, previous file kept as `.old`),
  falls back to "copy aside, remove, move, put back on failure" for file systems
  without an atomic replace, and verifies the result before reporting success.

### Tests

- 131 checks, including the seven scenarios the 1.3.0 review asked for:
  re-applying a package-only journal, a created file that refuses to be deleted,
  a registry key that refuses to be removed, a created key that gained another
  program's values, a wallpaper that cannot be restored, `-Merge` on a
  package-only journal, and both journal-write failure paths (atomic replace
  unavailable, and a swap that fails half way).
- The six-language lifecycle run now applies **all seven modules** (five
  packages) on each language, not just `core` and `taskbar`, and asserts the
  journal really lists them.

## [1.3.0] - 2026-12-09

A hardening release: every finding of the 1.2.0 audit, plus CI. No new features -
the point is that a restore now does what the README always claimed.

### Fixed

- **A failed restore no longer throws the backup away.** `Invoke-Restore` used to
  delete `state.json` unconditionally, so a restore that failed halfway (winget
  busy, a registry value that could not be written) destroyed the only record of
  the original settings. The journal is now deleted only when every step
  verified clean; otherwise it is rewritten with just the leftovers, the run is
  reported as incomplete, and both the CLI (exit code 2) and the window say so
  instead of "Restore complete".
- **Re-applying no longer overwrites the backup.** A second `-Apply` while a
  journal was active reset the "original value" of every key to the theme's own
  value, making a later restore a no-op. It is now refused (exit code 3, nothing
  written); `-Merge` extends the existing journal and keeps the first record of
  every value. The GUI asks before merging.
- **TranslucentTB's `settings.json` is only deleted when macOSify created it.**
  The revert used to remove the user's own configuration unconditionally. The
  file is now journaled as created-by-us or left alone.
- **`IsPackageInstalled` is used, not just defined.** A package the user already
  had is no longer reinstalled and, more importantly, no longer queued for
  uninstall by the restore. Only packages the theme actually installed are
  recorded.
- **The desktop shortcut is never overwritten or deleted.** If
  `Desktop\macOSify.lnk` already exists the apply leaves it alone and the
  restore does not touch it.
- **`Restore-Wallpaper` prefers the user's original file** and uses the copy in
  the state folder only when the original is gone (it used to be the other way
  round, which left the wallpaper pointing into `%LOCALAPPDATA%`).
- **`New-TrackedKey` is used:** a registry key the theme has to create is
  journaled before it is created, so the restore removes it again instead of
  leaving an empty key behind.
- **A restore verifies its own registry writes.** A value that silently stays
  wrong is reported as a leftover instead of counting as restored.
- **`-Language` reaches the elevated child.** The UAC re-launch dropped every
  switch that was not in its hard-coded list, so `-Language ru -Apply` used to
  come back in the system language. `-Merge` was missing for the same reason.
- **The elevated run is waited for.** `Start-Process -Verb RunAs` without `-Wait`
  meant the launcher exited 0 while the elevated window was still working, and
  its real exit code was lost.
- **`Enable-ComputerRestore` is documented.** Creating the restore point also
  turns System Restore on for the system drive when it was off; the help text
  and the README now say so, and `-NoRestorePoint` skips both.

### Added

- **CI** (`.github/workflows/ci.yml`): the Node suite on Ubuntu and Windows with
  Node 18 and 22, a UTF-8/no-BOM check on the language files, and
  `tests/smoke.ps1` on real Windows PowerShell 5.1 and PowerShell 7 - parsing,
  the BOM, dot-sourcing, `-Version`, every language table and every `T 'Key'` the
  app uses.
- **Release workflow** (`.github/workflows/release.yml`): tagging builds
  `macOSify-<version>.zip` plus a SHA-256 sum and attaches both to the release.
- A test host that models `winget` through the same path the app uses
  (`& $winget.Source ...`), so "already installed" and "uninstall refused" are
  actually exercised.
- 22 new checks: the restore-refusal, `-Merge`, partial-restore and
  leftover-journal scenarios, a silent registry no-op, the pre-existing package
  and shortcut, the user's TranslucentTB config, a legacy state file, and a full
  apply/guard/restore round trip in each of the six languages.

### Removed

- The 1.2.0 claim of "101 checks": the number printed by the suite is the number
  of checks executed, and it is now printed next to the number of `check()`
  blocks in the file, so the two can be compared.

## [1.2.0] - 2026-12-09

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
  and Explorer, covering an exact apply/restore round trip.

[1.4.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.4.0
[1.3.7]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.7
[1.3.6]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.6
[1.3.5]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.5
[1.3.4]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.4
[1.3.3]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.3
[1.3.2]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.2
[1.3.1]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.1
[1.3.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.3.0
[1.2.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.2.0
[1.1.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.1.0
[1.0.0]: https://github.com/JohnBirlich/MacOS_Theme/releases/tag/v1.0.0
