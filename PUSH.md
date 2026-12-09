# How to publish this repository

Everything in the working tree is ready to publish. The steps below are the
manual path.

**Run the commands from the repository root in Git Bash**, WSL, or any other
Bash-compatible terminal - not in PowerShell. They use `$(...)`, `sed` and
backslash line continuations, none of which PowerShell understands. The published release
itself has nothing to do with Bash: `release.yml` runs on the runner and names the
asset after the tag. §5 gives the PowerShell equivalent for a Windows machine
without Git Bash.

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
git commit -m "macOSify <version> - what changed, in one line"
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

## 5. Publish the release

`VER` must equal `$script:AppVersion` in `MacOSify.ps1`. The comparison accepts
the tag with or without the leading `v` and works numerically, so `1.10.0` is
correctly newer than `1.9.0`. The app reads
`https://api.github.com/repos/JohnBirlich/MacOS_Theme/releases/latest`; until a
release exists it reports "No published release found yet", which is expected.

```bash
VER=$(sed -n "s/^\$script:AppVersion *= *'\([^']*\)'.*/\1/p" MacOSify.ps1)
echo "$VER"
git tag -a "v$VER" -m "macOSify $VER"
git push origin "v$VER"
NOTES="${TMPDIR:-/tmp}/release-notes-$VER.md"
[ -f "$NOTES" ] || printf 'macOSify %s\n' "$VER" > "$NOTES"   # or write real notes
gh release create "v$VER" --title "macOSify $VER" --notes-file "$NOTES"
```

`sed` rather than `grep -oP`, because GNU grep's `-P` is not everywhere (macOS
ships BSD grep without it) and the release must not depend on which Bash you
have. `release.yml` deliberately does not read the file: a tag that disagrees with
`$script:AppVersion` fails the suite that the release job runs before it publishes
anything, which is a stronger check than parsing the name again. The same block in
PowerShell 7, for a Windows machine without Git Bash:

```powershell
$VER = (Select-String -Path MacOSify.ps1 -Pattern "^\`$script:AppVersion *= *'([^']*)'").Matches[0].Groups[1].Value
$VER
$notes = Join-Path $env:TEMP "release-notes-$VER.md"   # not /tmp: that is a Unix path
if (-not (Test-Path $notes)) { Set-Content -Path $notes -Value "macOSify $VER" -Encoding utf8 }
git tag -a "v$VER" -m "macOSify $VER"
git push origin "v$VER"
gh release create "v$VER" --title "macOSify $VER" --notes-file $notes
```

`$env:TEMP` rather than `/tmp`, and the notes file is created if it is absent:
`gh` fails on a missing `--notes-file`, and a snippet that only works after you
have prepared something else is not a snippet. To skip the file entirely, use
`--generate-notes`.

The suite fails if `PUSH.md` or `README.md` quotes a version that is not the
one in `MacOSify.ps1`, so a stale example cannot reach a release again.

Pushing a `v*` tag also runs `.github/workflows/release.yml`, which builds
`macOSify-<version>.zip` (+ `.sha256`) and attaches both to the release. If the
workflow is unavailable, do it by hand:

```bash
VER=$(sed -n "s/^\$script:AppVersion *= *'\([^']*\)'.*/\1/p" MacOSify.ps1)
zip -r "macOSify-$VER.zip" MacOSify.ps1 Launch.cmd Uninstall.cmd \
  README.md CHANGELOG.md LICENSE lang assets
sha256sum "macOSify-$VER.zip" > "macOSify-$VER.zip.sha256"
gh release upload "v$VER" "macOSify-$VER.zip" "macOSify-$VER.zip.sha256"
```

## 6. Repository settings worth setting once

* **About**: description "Give Windows 10/11 a macOS look - and take it back
  off again", the project URL, and topics `windows`, `macos`, `powershell`,
  `theming`, `devtools`.
* **Releases**: attach the ZIP of the folder (script + `.cmd` files + `assets`)
  so people can download and unzip without cloning - the release workflow does
  this automatically now.

* **Branch protection on `main`** (needs an admin token; a normal
  `GITHUB_TOKEN` gets HTTP 403 "Resource not accessible by integration"):

  The CI workflow ends with a job called **`ci-required`**. That is the name to
  require, not `Node suite (every OS, every language)`: a matrix job publishes
  one check per cell - `Node suite (every OS, every language) (ubuntu-latest, 18)`,
  `... (windows-latest, 22)` and so on - so a rule naming the job itself never
  matches anything. `ci-required` depends on all of them, fails when any of them
  did not succeed, and has one stable name.

  **Either** create a ruleset (the modern way, and what the GitHub UI edits).
  The block below is a heredoc, and a heredoc is broken by indentation: the
  closing `JSON` must start at column 1, and so does every command. Run it as
  written - a copy that has been indented to fit a list silently writes the
  `gh api` line *into* the JSON file and does nothing.

```bash
cat > "${TMPDIR:-/tmp}/ruleset.json" <<'JSON'
{
  "name": "protect-main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false
      } },
    { "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [{ "context": "ci-required" }]
      } },
    { "type": "deletion" },
    { "type": "non_fast_forward" }
  ]
}
JSON
gh api -X POST repos/JohnBirlich/MacOS_Theme/rulesets --input "${TMPDIR:-/tmp}/ruleset.json"
```

**...or** use the older branch-protection API, which takes the same single check:

```bash
gh api -X PUT repos/JohnBirlich/MacOS_Theme/branches/main/protection \
  -F required_status_checks.strict=true \
  -F 'required_status_checks.contexts[]=ci-required' \
  -F required_pull_request_reviews.required_approving_review_count=0 \
  -F enforce_admins=true -F restrictions=
```

Verify with `gh api repos/JohnBirlich/MacOS_Theme/branches/main --jq .protected`
(must print `true`) and `gh api repos/JohnBirlich/MacOS_Theme/rulesets`.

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
gpg --list-secret-keys --keyid-format=long   # copy the 16 hex digits after "sec"
git config --global user.signingkey YOUR-KEY-ID
git config --global tag.gpgsign true
```

The key id is written as a bare word, not as `<KEY-ID>`: in Bash angle brackets
mean redirection, so `signingkey <KEY-ID>` reads from a file that does not exist
instead of setting anything.

From then on every annotated tag is signed automatically, so §5's block needs no
change. To sign a tag that is already pushed (the tag has to be recreated, a
signature cannot be added to an existing one):

```bash
VER=$(sed -n "s/^\$script:AppVersion *= *'\([^']*\)'.*/\1/p" MacOSify.ps1)
git tag -d "v$VER"
git push origin ":refs/tags/v$VER"
git tag -a "v$VER" -m "macOSify $VER"
git push origin "v$VER"
```

Verify a published tag with:

```bash
VER=$(sed -n "s/^\$script:AppVersion *= *'\([^']*\)'.*/\1/p" MacOSify.ps1)
git fetch --tags
git tag -v "v$VER"
```

CI cannot do this for you: the private key would have to live in the repository's
secrets, which is a bigger risk than an unsigned tag.
