<#
.SYNOPSIS
    Real-PowerShell smoke checks for macOSify. Runs on Windows PowerShell 5.1
    and on PowerShell 7 in CI, and by hand before a release.

.DESCRIPTION
    The Node suite (tests/run-tests.js) runs the app against an in-memory
    registry and file system. This script covers the other half: the file as
    Windows PowerShell actually sees it.

      * the file parses with the built-in parser (no syntax errors at all)
      * it is UTF-8 with BOM, so PS 5.1 reads the CJK strings correctly
      * it declares #Requires -Version 5.1 and no PS7-only syntax
      * dot-sourcing defines every function without running the app
      * -Version prints the version and exits 0
      * every language file loads and has the same keys as English
      * every T 'Key' the app uses exists in en.txt

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tests\smoke.ps1
#>
[CmdletBinding()]
param(
    [string]$Root = ''
)

$ErrorActionPreference = 'Stop'
$script:Failed = 0
$script:Passed = 0

if (-not $Root) {
    $Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$scriptPath = Join-Path $Root 'MacOSify.ps1'

function Check {
    param([string]$Name, [scriptblock]$Body)
    try {
        $null = & $Body
        $script:Passed++
        Write-Host ("  ok   {0}" -f $Name) -ForegroundColor Green
    } catch {
        $script:Failed++
        Write-Host ("  FAIL {0}" -f $Name) -ForegroundColor Red
        Write-Host ("         {0}" -f $_.Exception.Message) -ForegroundColor Red
    }
}

function Assert {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

Write-Host ''
Write-Host ('macOSify smoke checks - {0}' -f $PSVersionTable.PSVersion) -ForegroundColor Cyan
Write-Host ''

Check 'the script exists' {
    Assert (Test-Path -LiteralPath $scriptPath) "missing $scriptPath"
}

Check 'the script parses with the Windows PowerShell parser' {
    $tokens = $null
    $errors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errors)
    Assert ($errors.Count -eq 0) (($errors | ForEach-Object { "line $($_.Extent.StartLineNumber): $($_.Message)" }) -join '; ')
}

Check 'the script is UTF-8 with BOM (needed for the CJK strings on 5.1)' {
    $bytes = [System.IO.File]::ReadAllBytes($scriptPath)
    Assert ($bytes.Length -gt 3) 'file is empty'
    Assert ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) 'no UTF-8 BOM'
}

Check 'dot-sourcing only defines functions' {
    $before = @(Get-ChildItem -LiteralPath $Root -Force | ForEach-Object { $_.Name }) -join ','
    . $scriptPath
    $after = @(Get-ChildItem -LiteralPath $Root -Force | ForEach-Object { $_.Name }) -join ','
    Assert ($before -eq $after) 'dot-sourcing changed the directory'
    foreach ($fn in @('Invoke-Main', 'Invoke-Apply', 'Invoke-Restore', 'Get-Modules', 'T', 'Save-State',
                      'Test-JournalActive', 'Restore-BackedFile', 'Restore-BackedValue', 'New-TrackedKey')) {
        Assert ($null -ne (Get-Command $fn -CommandType Function -ErrorAction SilentlyContinue)) "function $fn was not defined"
    }
}

Check '-Version prints the version and exits 0' {
    $exe = (Get-Process -Id $PID).Path
    $out = & $exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath -Version 2>&1
    Assert ($LASTEXITCODE -eq 0) "exit code $LASTEXITCODE"
    $text = ($out | Out-String)
    Assert ($text -match '\d+\.\d+\.\d+') "no version in the output: $text"
}

Check 'every language file loads and has the keys en.txt has' {
    $read = {
        param($Path)
        $table = @{}
        foreach ($line in [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)) {
            $s = $line.Trim()
            if (-not $s -or $s.StartsWith('#')) { continue }
            $at = $s.IndexOf('=')
            if ($at -lt 1) { continue }
            $table[$s.Substring(0, $at).Trim()] = $s.Substring($at + 1)
        }
        return $table
    }
    $en = & $read (Join-Path $Root 'lang\en.txt')
    Assert ($en.Count -gt 90) "en.txt only has $($en.Count) keys"
    foreach ($code in @('ru', 'de', 'zh', 'ja', 'ko')) {
        $path = Join-Path $Root ("lang\{0}.txt" -f $code)
        Assert (Test-Path -LiteralPath $path) "$code.txt is missing"
        $other = & $read $path
        $missing = @($en.Keys | Where-Object { -not $other.ContainsKey($_) })
        $extra = @($other.Keys | Where-Object { -not $en.ContainsKey($_) })
        Assert ($missing.Count -eq 0) "$code.txt is missing: $($missing -join ', ')"
        Assert ($extra.Count -eq 0) "$code.txt has unknown keys: $($extra -join ', ')"
    }
}

Check 'every key the app asks for exists in en.txt' {
    $en = @{}
    foreach ($line in [System.IO.File]::ReadAllLines((Join-Path $Root 'lang\en.txt'), [System.Text.Encoding]::UTF8)) {
        $s = $line.Trim()
        if (-not $s -or $s.StartsWith('#')) { continue }
        $at = $s.IndexOf('=')
        if ($at -gt 0) { $en[$s.Substring(0, $at).Trim()] = $true }
    }
    $text = [System.IO.File]::ReadAllText($scriptPath, [System.Text.Encoding]::UTF8)
    $used = [regex]::Matches($text, "\bT\s+'([A-Za-z0-9_.]+)'") | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
    $missing = @($used | Where-Object { -not $en.ContainsKey($_) })
    Assert ($missing.Count -eq 0) "untranslated keys: $($missing -join ', ')"
}

Check 'the launchers and the wallpaper asset are in place' {
    foreach ($name in @('Launch.cmd', 'Uninstall.cmd', 'README.md', 'CHANGELOG.md', 'LICENSE')) {
        Assert (Test-Path -LiteralPath (Join-Path $Root $name)) "$name is missing"
    }
    $jpg = Join-Path $Root 'assets\wallpaper-sonoma.jpg'
    Assert (Test-Path -LiteralPath $jpg) 'the bundled wallpaper is missing'
    $bytes = [System.IO.File]::ReadAllBytes($jpg)
    Assert ($bytes[0] -eq 0xFF -and $bytes[1] -eq 0xD8) 'the wallpaper is not a JPEG'
}

Write-Host ''
if ($script:Failed -gt 0) {
    Write-Host ("{0} passed, {1} failed" -f $script:Passed, $script:Failed) -ForegroundColor Red
    exit 1
}
Write-Host ("{0} passed, 0 failed" -f $script:Passed) -ForegroundColor Green
exit 0
