# How to publish this repository

Everything in the working tree is ready to publish. The steps below are the
manual path - run them from the repository root in PowerShell or Git Bash.

## 1. Check what is being published

```bash
git status
git diff --stat
```

Only these files belong in the repository:

```
MacOSify.ps1
Launch.cmd
Uninstall.cmd
README.md
CHANGELOG.md
lang/en.txt
lang/ru.txt
lang/de.txt
lang/zh.txt
lang/ja.txt
lang/ko.txt
PUSH.md
.gitignore
LICENSE
assets/wallpaper-sonoma.jpg
tests/ps/lexer.js
tests/ps/parser.js
tests/ps/interp.js
tests/ps/host.js
tests/run-tests.js
tests/smoke.ps1
.github/workflows/ci.yml
.github/workflows/release.yml
```

`state.json`, `activity.log`, `*.lnk` and the `backup/` folder are local state
and are already covered by `.gitignore` - they must never be committed.

## 2. Run the tests once

```bash
node tests/run-tests.js
```

The last line reports the number of checks executed (`N checks passed, 0
failed`) and, under it, how many `check()` blocks the file has - the
per-language blocks run six times, so the two numbers differ on purpose. There
are no npm dependencies to install.

On Windows, run the smoke checks as well - they use the real PowerShell parser:
real, not the test interpreter, which is the only way to catch a syntax error
the Node suite's parser happens to accept:

```powershell
powershell -ExecutionPolicy Bypass -File tests\smoke.ps1
```

## 3. Commit

```bash
git add -A
git commit -m "macOSify 1.3.1 - a restore that cannot lose data"
```

## 4. Push

```bash
git push origin HEAD
```

If this is a fresh clone that has never been pushed:

```bash
git remote add origin https://github.com/JohnBirlich/MacOS_Theme.git
git branch -M main
git push -u origin main
```

## 5. Publish the release (done for v1.2.0, v1.3.0 and v1.3.1 - keep for the next one)

The app checks `https://api.github.com/repos/JohnBirlich/MacOS_Theme/releases/latest`
and compares `tag_name` with its own version. Until a release exists the check
reports "No published release found yet", which is expected and harmless.

```bash
git tag -a v1.3.1 -m "macOSify 1.3.1"
git push origin v1.3.1
gh release create v1.3.1 \
  --title "macOSify 1.3.1" \
  --notes-file /tmp/release-notes-1.3.1.md
```

The tag must match the version in `MacOSify.ps1` (`1.3.1` in this tree), with or
without the leading `v`. The comparison accepts both and works numerically, so
`1.10.0` is correctly newer than `1.9.0`.

Pushing a `v*` tag also runs `.github/workflows/release.yml`, which builds
`macOSify-<version>.zip` (+ `.sha256`) and attaches both to the release. If the
workflow is unavailable, do it by hand:

```bash
zip -r macOSify-1.3.1.zip MacOSify.ps1 Launch.cmd Uninstall.cmd \
  README.md CHANGELOG.md LICENSE lang assets
sha256sum macOSify-1.3.1.zip > macOSify-1.3.1.zip.sha256
gh release upload v1.3.1 macOSify-1.3.1.zip macOSify-1.3.1.zip.sha256
```

## 6. Repository settings worth setting once

* **About**: description "Give Windows 10/11 a macOS look - and take it back
  off again", the project URL, and topics `windows`, `macos`, `powershell`,
  `theming`, `devtools`.
* **Releases**: attach the ZIP of the folder (script + `.cmd` files + `assets`)
  so people can download and unzip without cloning - the release workflow does
  this automatically now.
* **Branch protection on `main`**: require the `CI` checks (`Node suite`,
  `Windows PowerShell smoke checks`, `Parse the script with the real PowerShell
  parser`) before merging, and require a pull request. That is what makes the
  green suite mean something:

  ```bash
  gh api -X PUT repos/JohnBirlich/MacOS_Theme/branches/main/protection \
    -F required_status_checks.strict=true \
    -F 'required_status_checks.contexts[]=Node suite (every OS, every language)' \
    -F 'required_status_checks.contexts[]=Windows PowerShell smoke checks' \
    -F required_pull_request_reviews.required_approving_review_count=0 \
    -F enforce_admins=true -F restrictions=
  ```
* **Security**: nothing here writes outside `HKCU` and `%LOCALAPPDATA%`; it is
  fine to state that in the README (it is already under "Safety").

## Notes

* Line endings: Windows users download the ZIP, so CRLF in the `.cmd` files is
  fine. Git's default `core.autocrlf` on Windows handles this; if you want to be
  explicit, add a `.gitattributes` with `*.cmd text eol=crlf` and
  `*.ps1 text eol=crlf`.
* The wallpaper is a generated gradient, so there is no third-party image
  licence to worry about. The project itself stays GPL-3.0-or-later.

## 7. Signing tags (still manual)

GitHub signs the merge commits it creates itself, but an annotated tag pushed
from a laptop is only signed if the machine has a signing key. If `git tag -v
v1.x.y` says "no signature found", that is why. To sign releases with your own
key:

```bash
# once, on the machine that holds the key
git config --global user.signingkey <KEY-ID>
git config --global tag.gpgsign true

# from then on a tag is signed automatically
git tag -a v1.3.2 -m "macOSify 1.3.2"
git push origin v1.3.2
```

Verify a published tag with:

```bash
git fetch --tags
git tag -v v1.3.2
```

CI cannot do this for you: the private key would have to live in the repository's
secrets, which is a bigger risk than an unsigned tag.
