#Requires -Version 5.1
<#
.SYNOPSIS
    macOSify - give Windows 10/11 a macOS look, and take it back off again.

.DESCRIPTION
    A small WinForms app (plus a CLI) that installs the free components behind a
    macOS-style desktop, applies the matching registry tweaks, and can undo
    everything.

    Nothing is changed until you press "Apply theme". Before any change, the
    current wallpaper, every registry value about to be touched, and every file
    the theme creates or replaces are written to %LOCALAPPDATA%\macOSify\
    state.json, and "Restore Windows" replays that journal in reverse.
    state.json is deleted only when a restore finished without errors; after a
    partial restore it stays behind with the leftovers, so restore can be run
    again.

.PARAMETER Apply
    Run headless with the default module set (no GUI).

.PARAMETER Restore
    Undo the last apply and exit. Exits with 2 when the restore could not be
    completed and state.json was kept for another attempt.

.PARAMETER Only
    Comma separated module ids used with -Apply. Defaults to the default set.
    Valid ids: core,taskbar,seelen,translucenttb,mica,powertoys,windhawk

.PARAMETER Version
    Print the version and exit. Does not require administrator rights.

.PARAMETER KeepOpen
    Wait for Enter before closing (used by Launch.cmd / Uninstall.cmd).

.PARAMETER NoElevate
    Never try to re-launch elevated.

.PARAMETER NoRestorePoint
    Skip System Restore point creation. Without this switch the apply does two
    things beyond the theme itself: it enables System Restore on the system
    drive when it was off (Enable-ComputerRestore) and then creates one
    checkpoint (Checkpoint-Computer). Use -NoRestorePoint if you do not want
    either side effect.

.PARAMETER NoExplorerRestart
    Do not restart Explorer at the end.

.PARAMETER Merge
    Apply on top of an existing state.json instead of refusing. Every recorded
    original is kept, so a later restore still returns the pre-theme state;
    only genuinely new values, keys, files and packages are added.

.PARAMETER Language
    Interface language: en, ru, de, zh, ja or ko. Uses the file lang\<code>.txt
    next to this script. Defaults to the Windows display language, falling back
    to English. A code with no matching file is ignored rather than failing.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Apply -Only core,taskbar

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Restore

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\MacOSify.ps1 -Language ru

.NOTES
    Project : https://github.com/JohnBirlich/MacOS_Theme
    License : GPL-3.0-or-later
#>
[CmdletBinding()]
param(
    [switch]$Apply,
    [switch]$Restore,
    [string]$Only = '',
    [switch]$Version,
    [switch]$KeepOpen,
    [switch]$NoElevate,
    [switch]$NoRestorePoint,
    [switch]$NoExplorerRestart,
    [switch]$Merge,
    [switch]$SelfTest,
    [string]$Language = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

$script:AppName     = 'macOSify'
$script:AppVersion  = '1.4.0'
$script:ProjectUrl  = 'https://github.com/JohnBirlich/MacOS_Theme'
$script:IssuesUrl   = 'https://github.com/JohnBirlich/MacOS_Theme/issues/new/choose'
$script:ReleasesApi = 'https://api.github.com/repos/JohnBirlich/MacOS_Theme/releases/latest'

# Where assets\ and lang\ live. Packaged with ps2exe, $PSScriptRoot is empty and
# $MyInvocation.MyCommand.Definition is not a path at all - calling Split-Path on
# it throws "Illegal characters in path" before anything else runs. The wrapper
# provides $ScriptRoot, and the folder holding macOSify.exe is the one with the
# assets next to it, so that wins.
$script:ScriptRoot = ''
if (Test-Path Variable:\MacOSify_Compiled) {
    try {
        $exeDir = Split-Path -Parent ([System.Environment]::GetCommandLineArgs()[0])
        if ($exeDir -and (Test-Path -LiteralPath $exeDir)) { $script:ScriptRoot = $exeDir }
    } catch { }
} elseif ($PSScriptRoot) {
    $script:ScriptRoot = $PSScriptRoot
} elseif (Test-Path Variable:\ScriptRoot) {
    $script:ScriptRoot = $ScriptRoot
} else {
    try { $script:ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Definition } catch { }
}
if ($script:ScriptRoot -and (($script:ScriptRoot -match '[\"\u0000]'))) {
    $script:ScriptRoot = ''
}
$script:WallpaperSource = if ($script:ScriptRoot) { Join-Path $script:ScriptRoot 'assets\wallpaper-sonoma.jpg' } else { '' }

$script:LogLines        = New-Object System.Collections.ArrayList
$script:OnLog           = $null
$script:BackedValues    = New-Object System.Collections.ArrayList
$script:BackedKeys      = New-Object System.Collections.ArrayList
$script:AppliedModules  = New-Object System.Collections.ArrayList
$script:AppliedPackages = New-Object System.Collections.ArrayList
$script:BackedFiles     = New-Object System.Collections.ArrayList
$script:CreatedShortcut = $null
$script:ShortcutExisted = $false
$script:WallpaperInfo   = $null
$script:OriginalState   = $null
$script:Options         = @{ SkipPackages = $false; TrackWrites = $true }
$script:StateVersion    = 2

# ---------------------------------------------------------------------------
# Localisation (English, Russian, German, Chinese, Japanese, Korean)
# ---------------------------------------------------------------------------
# Strings live in lang\<code>.txt next to this script: one Key=Text per line.
# {0}, {1} ... are filled in by T. Adding a language = adding a file; any code
# that has a file is accepted, and the shipped order below is what the EN | RU
# switch in the window cycles through.

$script:LangDir     = if ($script:ScriptRoot) { Join-Path $script:ScriptRoot 'lang' } else { '' }
$script:LangStrings = @{}
$script:LangCode    = 'en'

# Order matters only for the language switch in the window. The labels are not
# translated on purpose: you must be able to find your own language from any
# other one.
$script:LangOrder = @(
    @{ Code = 'en'; Label = 'EN' }
    @{ Code = 'ru'; Label = 'RU' }
    @{ Code = 'de'; Label = 'DE' }
    @{ Code = 'zh'; Label = 'ZH' }
    @{ Code = 'ja'; Label = 'JA' }
    @{ Code = 'ko'; Label = 'KO' }
)

function Test-LangCode {
    <# True when lang\<code>.txt exists. Used to validate -Language. #>
    param([string]$Code)
    if ([string]::IsNullOrWhiteSpace($Code)) { return $false }
    $file = Join-Path $script:LangDir (('{0}.txt' -f $Code.Trim().ToLowerInvariant()))
    return (Test-Path -LiteralPath $file)
}

function ConvertTo-LangCode {
    <#
        Map a culture name to one of our resource codes, or '' when there is no
        matching translation. Handles the Chinese scripts (zh-Hans / zh-CN /
        zh-SG -> zh, zh-Hant / zh-TW / zh-HK -> zh) as well as plain languages.
    #>
    param([string]$Name)

    if ([string]::IsNullOrWhiteSpace($Name)) { return '' }
    $lower = $Name.Trim().ToLowerInvariant()

    # exact match first: en, ru, de, zh, ja, ko
    if (Test-LangCode $lower) { return $lower }

    # zh-Hans, zh-Hant, zh-CN, sr-Latn-RS ...
    $parts = $lower -split '[-_]'
    if ($parts.Count -gt 0) {
        $primary = $parts[0]
        if ($primary -eq 'zh') { return 'zh' }
        if (Test-LangCode $primary) { return $primary }
    }

    # Windows has no bare "zh" culture: Chinese is reported as zh-CN, zh-TW ...
    if ($lower.StartsWith('zh')) { return 'zh' }
    return ''
}

function Get-SystemLanguage {
    <# Windows display language -> resource code, English when nothing matches. #>
    try {
        $culture = [System.Globalization.CultureInfo]::CurrentUICulture
        foreach ($name in @($culture.Name, [string]$culture.TwoLetterISOLanguageName, $culture.Parent.Name, [string]$culture.Parent.TwoLetterISOLanguageName)) {
            $code = ConvertTo-LangCode -Name $name
            if ($code -ne '') { return $code }
        }
        # Last resort: the registry value Windows itself uses for the UI language
        try {
            $v = Get-RegValue -Key 'HKCU:\Control Panel\Desktop' -Name 'PreferredUILanguages'
            if ($null -ne $v) {
                foreach ($candidate in ([string]$v.Value -split ',')) {
                    $code = ConvertTo-LangCode -Name $candidate
                    if ($code -ne '') { return $code }
                }
            }
        } catch { }
    } catch { }
    return 'en'
}

function Get-LangLabel {
    <# The two letter badge shown in the window for a code. #>
    param([string]$Code)
    foreach ($entry in $script:LangOrder) {
        if ($entry.Code -eq $Code) { return $entry.Label }
    }
    return $Code.ToUpperInvariant()
}

function Get-NextLangCode {
    <# Cycle EN -> RU -> DE -> ZH -> JA -> KO -> EN, skipping files that are absent. #>
    param([string]$Code)

    $codes = @()
    foreach ($entry in $script:LangOrder) {
        if (Test-LangCode $entry.Code) { $codes += $entry.Code }
    }
    if ($codes.Count -eq 0) { return 'en' }
    $index = [Array]::IndexOf($codes, $Code)
    if ($index -lt 0 -or $index -eq ($codes.Count - 1)) { return $codes[0] }
    return $codes[$index + 1]
}

function Import-Language {
    <#
        Load lang\<code>.txt into $script:LangStrings. Unknown codes and missing
        files fall back to the code the script ships with, and a key that is
        absent from the chosen file keeps falling back to English - so a partial
        translation never leaves the UI blank.
    #>
    param([string]$Code)

    $en = @{}
    $chosen = @{}
    $wanted = 'en'
    if (-not [string]::IsNullOrWhiteSpace($Code)) { $wanted = $Code.Trim().ToLowerInvariant() }

    foreach ($pair in @(@{ Code = 'en'; Table = $en }, @{ Code = $wanted; Table = $chosen })) {
        if (-not $script:LangDir) { continue }
        $file = Join-Path $script:LangDir (('{0}.txt' -f $pair.Code))
        if (-not (Test-Path -LiteralPath $file)) { continue }
        try {
            foreach ($raw in @(Get-Content -LiteralPath $file -Encoding UTF8 -ErrorAction Stop)) {
                $line = ([string]$raw).Trim()
                if ($line -eq '' -or $line.StartsWith('#')) { continue }
                $split = $line.IndexOf('=')
                if ($split -lt 1) { continue }
                $key = $line.Substring(0, $split).Trim()
                $text = $line.Substring($split + 1).Trim()
                if ($key -ne '') { $pair.Table[$key] = $text }
            }
        } catch { }
    }

    if ($wanted -eq 'en' -or $chosen.Count -eq 0) {
        if ($chosen.Count -gt 0 -and $wanted -ne 'en') {
            foreach ($k in $chosen.Keys) { $en[$k] = $chosen[$k] }
        }
        $script:LangStrings = $en
        $script:LangCode = 'en'
        return $script:LangCode
    }

    foreach ($k in $chosen.Keys) { $en[$k] = $chosen[$k] }
    $script:LangStrings = $en
    $script:LangCode = if ((Test-LangCode $wanted) -and $chosen.Count -gt 0) { $wanted } else { 'en' }
    return $script:LangCode
}

function T {
    <#
        Localised text for Key, with -f style placeholders. A missing key prints
        the key itself, which makes a typo obvious on screen without throwing.
    #>
    param([Parameter(Mandatory)][string]$Key, [object[]]$Value)

    $text = $null
    if ($script:LangStrings.ContainsKey($Key)) { $text = [string]$script:LangStrings[$Key] }
    if ($null -eq $text) { return $Key }

    $values = @()
    if ($null -ne $Value) { $values = @($Value) }
    if ($values.Count -eq 0) { return $text }
    return ($text -f $values)
}

# Preload English so the strings below are usable before the entry point runs.
$null = Import-Language -Code 'en'

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

function Write-Log {
    <#
        Append a line to the in-memory buffer, the activity log file and the GUI
        (when one is open). Logging must never be the thing that breaks a run,
        so every side effect here is wrapped.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][AllowEmptyString()][string]$Message = '',
        [ValidateSet('Info', 'Ok', 'Warn', 'Error', 'Step')][string]$Level = 'Info'
    )

    $stamp  = (Get-Date).ToString('HH:mm:ss')
    $prefix = switch ($Level) {
        'Ok'    { '  [ok] ' }
        'Warn'  { '  [!]  ' }
        'Error' { '  [x]  ' }
        'Step'  { '> ' }
        default { '       ' }
    }
    $line = '{0}{1}{2}' -f $stamp, $prefix, $Message

    [void]$script:LogLines.Add($line)

    if ($null -ne $script:OnLog) {
        try { & $script:OnLog $line } catch { }
    }

    switch ($Level) {
        'Error' { Write-Host $line -ForegroundColor Red }
        'Warn'  { Write-Host $line -ForegroundColor Yellow }
        'Ok'    { Write-Host $line -ForegroundColor Green }
        'Step'  { Write-Host $line -ForegroundColor Cyan }
        default { Write-Host $line }
    }

    try {
        $logFile = Join-Path $script:StateDir 'activity.log'
        Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch { }
}

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

function Get-AppDataRoot {
    <# First usable per-user folder. Never returns an empty string. #>
    foreach ($candidate in @($env:LOCALAPPDATA, $env:APPDATA, $env:TEMP, $env:TMP)) {
        if (-not [string]::IsNullOrWhiteSpace($candidate)) { return $candidate }
    }
    return [System.IO.Path]::GetTempPath()
}

function Ensure-Directory {
    param([Parameter(Mandatory)][string]$Path)
    if (-not [System.IO.Directory]::Exists($Path)) {
        # .NET rather than New-Item: still works when the provider is missing.
        [void][System.IO.Directory]::CreateDirectory($Path)
    }
}

function Get-StateDir {
    $dir = Join-Path (Get-AppDataRoot) 'macOSify'
    Ensure-Directory $dir
    return $dir
}

$script:StateDir  = Get-StateDir
$script:StateFile = Join-Path $script:StateDir 'state.json'
$script:StateOldFile = $script:StateFile + '.old'
$script:BackupDir = Join-Path $script:StateDir 'backup'

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

function Test-Admin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($id)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function ConvertTo-AbgrColor {
    <#
        Windows keeps accent colours as 0x00BBGGRR (alpha stripped). Swapping
        red and blue here is the classic "accent came out wrong" bug, so the
        conversion lives in exactly one tested place.
    #>
    param(
        [Parameter(Mandatory)][int]$R,
        [Parameter(Mandatory)][int]$G,
        [Parameter(Mandatory)][int]$B
    )
    foreach ($c in @($R, $G, $B)) {
        if ($c -lt 0 -or $c -gt 255) { throw "Colour component out of range: $c" }
    }
    return [int](($B -shl 16) -bor ($G -shl 8) -bor $R)
}

function ConvertFrom-ColorHex {
    param([Parameter(Mandatory)][string]$Hex)
    $h = $Hex.TrimStart('#')
    if ($h.Length -ne 6) { throw "Expected a 6 digit hex colour, got '$Hex'" }
    return @{
        R = [Convert]::ToInt32($h.Substring(0, 2), 16)
        G = [Convert]::ToInt32($h.Substring(2, 2), 16)
        B = [Convert]::ToInt32($h.Substring(4, 2), 16)
    }
}

function Compare-AppVersion {
    <# Compare dotted versions, ignoring any 'v' prefix. Returns -1, 0 or 1. #>
    param([string]$Left, [string]$Right)

    $numbers = {
        param($v)
        $clean = ($v -replace '[^0-9.]', '').Trim('.')
        $parts = @()
        foreach ($p in $clean.Split('.')) {
            if ($p -eq '') { $parts += 0 } else { $parts += [int]$p }
        }
        return $parts
    }

    $l = @(& $numbers $Left)
    $r = @(& $numbers $Right)
    $len = [Math]::Max($l.Count, $r.Count)
    for ($i = 0; $i -lt $len; $i++) {
        $lv = if ($i -lt $l.Count) { $l[$i] } else { 0 }
        $rv = if ($i -lt $r.Count) { $r[$i] } else { 0 }
        if ($lv -lt $rv) { return -1 }
        if ($lv -gt $rv) { return 1 }
    }
    return 0
}

function Format-Bytes {
    param([long]$Bytes)
    $kb = 1024
    $mb = 1048576
    if ($Bytes -ge $mb) { return '{0:N1} MB' -f ($Bytes / $mb) }
    if ($Bytes -ge $kb) { return '{0:N1} KB' -f ($Bytes / $kb) }
    return "$Bytes B"
}

# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------

function Split-RegistryPath {
    <#
        'HKCU:\Software\X' -> Hive 'HKCU', SubKey 'Software\X'.
        The hive is everything before the first backslash. (The PSDrive form is
        one character longer than the hive name, so anything that strips a fixed
        number of characters gets this wrong for at least one hive.)
    #>
    param([Parameter(Mandatory)][string]$Key)

    $clean = $Key.Trim()
    while ($clean.EndsWith('\')) { $clean = $clean.Substring(0, $clean.Length - 1) }
    $idx = $clean.IndexOf('\')
    if ($idx -lt 1) {
        return @{ Hive = $clean.TrimEnd(':'); SubKey = '' }
    }
    return @{
        Hive   = $clean.Substring(0, $idx).TrimEnd(':')
        SubKey = $clean.Substring($idx + 1)
    }
}

# Script-scope on purpose: the registry adapters below are invoked later from
# other functions, where function locals are no longer visible.
$script:RegistryHives = @{}

function Get-RegistryHive {
    param([Parameter(Mandatory)][string]$Name)
    if ($script:RegistryHives.Count -eq 0) {
        $script:RegistryHives = @{
            'HKCU' = [Microsoft.Win32.RegistryHive]::CurrentUser
            'HKLM' = [Microsoft.Win32.RegistryHive]::LocalMachine
            'HKCR' = [Microsoft.Win32.RegistryHive]::ClassesRoot
            'HKU'  = [Microsoft.Win32.RegistryHive]::Users
            'HKCC' = [Microsoft.Win32.RegistryHive]::CurrentConfig
        }
    }
    $key = $Name.ToUpperInvariant()
    if (-not $script:RegistryHives.ContainsKey($key)) {
        throw "Unsupported registry hive: $Name"
    }
    return $script:RegistryHives[$key]
}

function Open-RegistryKey {
    param(
        [Parameter(Mandatory)][string]$Path,
        [switch]$Writable,
        [switch]$Create
    )

    $parts = Split-RegistryPath -Key $Path
    $hive = Get-RegistryHive -Name $parts.Hive
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Default)
    if ($parts.SubKey -eq '') {
        if ($base) { return $base }
        throw "Could not open registry hive $($parts.Hive)"
    }
    $sub = $null
    if ($Create -and $Writable) {
        $sub = $base.CreateSubKey($parts.SubKey)
    } elseif ($Writable) {
        $sub = $base.OpenSubKey($parts.SubKey, $true)
    } else {
        $sub = $base.OpenSubKey($parts.SubKey, $false)
    }
    $base.Dispose()
    return $sub
}

function New-NativeRegistry {
    <# Real registry, Microsoft.Win32 backed. Same shape as the test double. #>
    return @{
        Name = 'native'

        Get = {
            param($Key, $Name)
            $k = Open-RegistryKey -Path $Key
            if ($null -eq $k) { return $null }
            try {
                $names = $k.GetValueNames()
                if ($names -notcontains $Name) { return $null }
                return @{
                    Kind  = [string]$k.GetValueKind($Name)
                    Value = $k.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                }
            } finally { $k.Dispose() }
        }

        Set = {
            param($Key, $Name, $Kind, $Value)
            $k = Open-RegistryKey -Path $Key -Writable -Create
            if ($null -eq $k) { throw "Could not open or create registry key $Key" }
            try {
                $kindValue = [Microsoft.Win32.RegistryValueKind]::$Kind
                $k.SetValue($Name, $Value, $kindValue)
            } finally { $k.Dispose() }
        }

        Remove = {
            param($Key, $Name)
            if ([string]::IsNullOrEmpty($Name)) { return }
            $k = Open-RegistryKey -Path $Key -Writable
            if ($null -eq $k) { return }
            try {
                if ($k.GetValueNames() -contains $Name) { $k.DeleteValue($Name, $false) }
            } finally { $k.Dispose() }
        }

        KeyExists = {
            param($Key)
            $k = Open-RegistryKey -Path $Key
            if ($null -eq $k) { return $false }
            $k.Dispose()
            return $true
        }

        GetValueNames = {
            param($Key)
            $k = Open-RegistryKey -Path $Key
            if ($null -eq $k) { return @() }
            try { return @($k.GetValueNames()) } finally { $k.Dispose() }
        }

        GetSubKeyNames = {
            param($Key)
            $k = Open-RegistryKey -Path $Key
            if ($null -eq $k) { return @() }
            try { return @($k.GetSubKeyNames()) } finally { $k.Dispose() }
        }

        EnsureKey = {
            param($Key)
            if (Test-RegKey -Key $Key) { return }
            # Remember the key BEFORE creating it: a restore that runs after a
            # partial apply must still know this key was not there before.
            Add-BackedKey -Key $Key
            $k = Open-RegistryKey -Path $Key -Writable -Create
            if ($k) { $k.Dispose() }
        }

        RemoveKey = {
            <#
                Delete ONE leaf key, never a tree, and never quietly: an error is
                re-thrown and the result is verified afterwards, so the caller
                cannot record a key as removed when it is still there.
            #>
            param($Key)
            $parts = Split-RegistryPath -Key $Key
            if ($parts.SubKey -eq '') { throw "Refusing to delete a whole hive ($Key)." }
            $slash = $parts.SubKey.LastIndexOf('\')
            $parent = if ($slash -gt 0) { $parts.SubKey.Substring(0, $slash) } else { '' }
            $leaf = if ($slash -gt 0) { $parts.SubKey.Substring($slash + 1) } else { $parts.SubKey }

            $parentKey = if ($parent -eq '') { Open-RegistryKey -Path $parts.Hive -Writable } else { Open-RegistryKey -Path ("{0}:\{1}" -f $parts.Hive, $parent) -Writable }
            if ($null -eq $parentKey) { throw "Could not open the parent of $Key" }
            try {
                # Non-recursive on purpose: a key that has grown subkeys since
                # we created it now holds somebody else's data.
                $parentKey.DeleteSubKey($leaf, $false)
            } finally { $parentKey.Dispose() }

            if (Test-RegKey -Key $Key) { throw "The registry key $Key could not be removed." }
        }
    }
}

$script:Registry = New-NativeRegistry

function Get-RegValue {
    param([Parameter(Mandatory)][string]$Key, [Parameter(Mandatory)][string]$Name)
    return & $script:Registry.Get $Key $Name
}

function Set-RegValue {
    param(
        [Parameter(Mandatory)][string]$Key,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Kind,
        [AllowEmptyString()]$Value = ''
    )
    & $script:Registry.Set $Key $Name $Kind $Value
}

function Remove-RegValue {
    param([Parameter(Mandatory)][string]$Key, [Parameter(Mandatory)][string]$Name)
    & $script:Registry.Remove $Key $Name
}

function Test-RegKey {
    param([Parameter(Mandatory)][string]$Key)
    return [bool](& $script:Registry.KeyExists $Key)
}

# ---------------------------------------------------------------------------
# Tracked writes
# ---------------------------------------------------------------------------

function ConvertTo-StoredValue {
    <# Serialise a registry value into something JSON can hold. #>
    param([string]$Kind, $Value)
    if ($null -eq $Value) { return $null }
    switch ($Kind) {
        'Binary'      { return [Convert]::ToBase64String([byte[]]$Value) }
        'MultiString' { return (@($Value) -join "`n") }
        'None'        { return $null }
        default       { return $Value }
    }
}

function ConvertFrom-StoredValue {
    param([string]$Kind, $Value)
    if ($null -eq $Value) { return $null }
    switch ($Kind) {
        'Binary'      { return , [Convert]::FromBase64String([string]$Value) }
        'MultiString' { return , @([string]$Value -split "`n") }
        'DWord'       { return [int]$Value }
        'QWord'       { return [long]$Value }
        default       { return [string]$Value }
    }
}

function Get-BackedValueEntry {
    <# The FIRST recorded state for a value id - after that it is never overwritten. #>
    param([string]$Id)
    foreach ($entry in $script:BackedValues) {
        if ($entry.Id -eq $Id) { return $entry }
    }
    return $null
}

function Add-BackedKey {
    <#
        Remember that a registry key did not exist before we touched it, so a
        restore can delete it again. Idempotent: a key is recorded once.
    #>
    param([Parameter(Mandatory)][string]$Key)

    if (-not $script:Options.TrackWrites) { return }
    foreach ($k in $script:BackedKeys) {
        if ($k.Key -eq $Key) { return }
    }
    [void]$script:BackedKeys.Add([ordered]@{ Key = $Key; Existed = $false })
}

function Restore-BackedValue {
    <#
        Put one value back to the state recorded in the journal. Shared by the
        restore run and by its verification pass, so both agree on what
        "restored" means.
    #>
    param($Entry)

    if ($Entry.Existed) {
        $value = ConvertFrom-StoredValue -Kind ([string]$Entry.Kind) -Value $Entry.Value
        Set-RegValue -Key $Entry.Key -Name $Entry.Name -Kind ([string]$Entry.Kind) -Value $value
        return $true
    }
    Remove-RegValue -Key $Entry.Key -Name $Entry.Name
    return $false
}

function Test-BackedValue {
    <# $true when the registry already matches the recorded original state. #>
    param($Entry)

    $current = Get-RegValue -Key $Entry.Key -Name $Entry.Name
    if (-not $Entry.Existed) { return ($null -eq $current) }
    if ($null -eq $current) { return $false }
    $stored = ConvertTo-StoredValue -Kind ([string]$current.Kind) -Value $current.Value
    if ([string]$current.Kind -ne [string]$Entry.Kind) { return $false }
    return ($stored -eq $Entry.Value)
}

function Set-TrackedValue {
    <#
        Write a registry value, recording its previous state exactly once. The
        first write wins: a second Apply must not turn the theme's own value into
        the "original" one. Existed = $false means restore deletes the value
        again instead of writing a made-up default.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Key,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Kind,
        [AllowEmptyString()]$Value = ''
    )

    $id = '{0}|{1}' -f $Key, $Name
    if ($script:Options.TrackWrites -and $null -eq (Get-BackedValueEntry -Id $id)) {
        $existing = Get-RegValue -Key $Key -Name $Name
        $entry = [ordered]@{
            Id      = $id
            Key     = $Key
            Name    = $Name
            Existed = $false
            Kind    = 'String'
            Value   = $null
        }
        if ($null -ne $existing) {
            $entry.Existed = $true
            $entry.Kind    = [string]$existing.Kind
            $entry.Value   = ConvertTo-StoredValue -Kind $existing.Kind -Value $existing.Value
        }
        [void]$script:BackedValues.Add($entry)
    }

    # Creating a key that was not there is a tracked change in its own right.
    if ($script:Options.TrackWrites -and -not (Test-RegKey -Key $Key)) {
        Add-BackedKey -Key $Key
    }

    Set-RegValue -Key $Key -Name $Name -Kind ([string]$Kind) -Value $Value
}

function Remove-TrackedValue {
    param([Parameter(Mandatory)][string]$Key, [Parameter(Mandatory)][string]$Name)

    $id = '{0}|{1}' -f $Key, $Name
    if ($script:Options.TrackWrites -and $null -eq (Get-BackedValueEntry -Id $id)) {
        $existing = Get-RegValue -Key $Key -Name $Name
        $entry = [ordered]@{
            Id      = $id
            Key     = $Key
            Name    = $Name
            Existed = $false
            Kind    = 'String'
            Value   = $null
        }
        if ($null -ne $existing) {
            $entry.Existed = $true
            $entry.Kind    = [string]$existing.Kind
            $entry.Value   = ConvertTo-StoredValue -Kind $existing.Kind -Value $existing.Value
        }
        [void]$script:BackedValues.Add($entry)
    }

    Remove-RegValue -Key $Key -Name $Name
}

function New-TrackedKey {
    <# Create a key if it does not exist, remembering so restore can drop it. #>
    param([Parameter(Mandatory)][string]$Key)

    if (Test-RegKey -Key $Key) { return }
    Add-BackedKey -Key $Key
    & $script:Registry.EnsureKey $Key
}

function Add-BackedFile {
    <#
        Journal a file whose content we are about to replace or delete, so a
        restore can put back exactly what was there: Existed, Content (base64)
        and the saved copy under backup\files.
    #>
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Content,
        [string]$SavedPath = ''
    )

    if (-not $script:Options.TrackWrites) { return }
    foreach ($f in $script:BackedFiles) {
        if ($f.Path -eq $Path) { return }
    }
    [void]$script:BackedFiles.Add([ordered]@{
        Path      = $Path
        Existed   = $true
        Content   = [Convert]::ToBase64String([byte[]][System.Text.Encoding]::UTF8.GetBytes([string]$Content))
        SavedPath = $SavedPath
    })
}

function Add-CreatedFile {
    <# Journal a file that did not exist before us, so restore deletes it again. #>
    param([Parameter(Mandatory)][string]$Path)

    if (-not $script:Options.TrackWrites) { return }
    foreach ($f in $script:BackedFiles) {
        if ($f.Path -eq $Path) { return }
    }
    [void]$script:BackedFiles.Add([ordered]@{ Path = $Path; Existed = $false; Content = $null })
}

function Restore-BackedFile {
    <#
        Put one journalled file back: rewrite the old content, or delete the
        one we created. Both branches are verified afterwards and throw when
        the file system did not actually reach the expected state - a silent
        "already done" here would let the restore throw its journal away.
    #>
    param($Entry)

    $path = [string]$Entry.Path
    if ([string]::IsNullOrWhiteSpace($path)) { throw 'The journal contains an empty file path.' }

    if ($Entry.Existed) {
        if ([string]::IsNullOrEmpty([string]$Entry.Content)) {
            throw "No saved copy of $path is recorded, so it cannot be restored."
        }
        $text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$Entry.Content))
        $dir = [System.IO.Path]::GetDirectoryName($path)
        if ($dir) { Ensure-Directory $dir }
        [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
        if (-not (Test-Path -LiteralPath $path)) { throw "The file $path could not be written back." }
        return $true
    }

    if (Test-Path -LiteralPath $path) {
        Remove-Item -LiteralPath $path -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $path) { throw "The file $path could not be deleted." }
    return $false
}

function Install-TrackedPackage {
    <#
        Install a package only when it is missing, and record it only when we
        were the ones who installed it. A package the user already had must
        never end up on the uninstall list.
    #>
    param([Parameter(Mandatory)][string]$PackageId)

    if (& $script:System.IsPackageInstalled $PackageId) {
        Write-Log (T 'Log.PackagePresent' -Value $PackageId) -Level Info
        return $false
    }
    & $script:System.InstallPackage $PackageId
    if ($script:Options.TrackWrites) { [void]$script:AppliedPackages.Add($PackageId) }
    return $true
}

# ---------------------------------------------------------------------------
# System layer
# ---------------------------------------------------------------------------

function Set-DesktopWallpaper {
    <# SPI_SETDESKWALLPAPER plus the persisted fit style. #>
    param(
        [Parameter(Mandatory)][string]$Path,
        [string]$Style = '10',
        [string]$Tile = '0'
    )

    if (-not ('Win32.Wallpaper' -as [type])) {
        Add-Type -Namespace Win32 -Name Wallpaper -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto, SetLastError = true)]
public static extern int SystemParametersInfo(int uAction, int uParam, string lpvParam, int fuWinIni);
'@
    }
    $SPI_SETDESKWALLPAPER = 0x0014
    $SPIF_UPDATEINIFILE   = 0x01
    $SPIF_SENDCHANGE      = 0x02
    $rc = [Win32.Wallpaper]::SystemParametersInfo($SPI_SETDESKWALLPAPER, 0, $Path, ($SPIF_UPDATEINIFILE -bor $SPIF_SENDCHANGE))
    if ($rc -eq 0) { throw 'SystemParametersInfo could not set the wallpaper.' }

    # Tracked, so the user's original fit style comes back on restore.
    Set-TrackedValue -Key 'HKCU:\Control Panel\Desktop' -Name 'WallpaperStyle' -Kind 'String' -Value $Style
    Set-TrackedValue -Key 'HKCU:\Control Panel\Desktop' -Name 'TileWallpaper' -Kind 'String' -Value $Tile
}

function New-NativeSystem {
    <# Every Windows side effect lives here, so tests can swap the whole layer. #>
    return @{
        Name = 'native'

        FileExists = { param($Path) return [System.IO.File]::Exists($Path) }

        CopyFile = {
            param($From, $To)
            $dir = [System.IO.Path]::GetDirectoryName($To)
            if ($dir) { Ensure-Directory $dir }
            [System.IO.File]::Copy($From, $To, $true)
            return $true
        }

        DeleteFile = {
            param($Path)
            if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Delete($Path) }
            return $true
        }

        SetWallpaper = {
            param($Path, $Style, $Tile)
            Set-DesktopWallpaper -Path $Path -Style ([string]$Style) -Tile ([string]$Tile)
            return $true
        }

        WingetAvailable = {
            return ($null -ne (Get-Command 'winget.exe' -ErrorAction SilentlyContinue))
        }

        IsPackageInstalled = {
            param($PackageId)
            $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
            if (-not $winget) { return $false }
            $out = & $winget.Source 'list' '--id' $PackageId '--exact' '--accept-source-agreements' '--disable-interactivity' 2>&1
            foreach ($line in @($out)) {
                if ([string]$line -like "*$PackageId*") { return $true }
            }
            return $false
        }

        InstallPackage = {
            param($PackageId)
            $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
            if (-not $winget) { throw 'winget was not found. Install "App Installer" from the Microsoft Store, then try again.' }
            $arguments = @(
                'install', '--id', $PackageId, '--exact',
                '--silent', '--accept-package-agreements', '--accept-source-agreements',
                '--disable-interactivity'
            )
            $p = Start-Process -FilePath $winget.Source -ArgumentList $arguments -Wait -PassThru -NoNewWindow
            if ($p.ExitCode -ne 0) { throw "winget failed for $PackageId (exit code $($p.ExitCode))." }
            return $true
        }

        UninstallPackage = {
            <#
                Remove a package. "It is not there" counts as done: a restore
                repeats its steps after a partial run, so an already-removed
                package must not fail the second attempt.
            #>
            param($PackageId)
            $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
            if (-not $winget) { return $false }
            if (-not (& $script:System.IsPackageInstalled $PackageId)) { return $true }
            $arguments = @(
                'uninstall', '--id', $PackageId, '--exact',
                '--silent', '--accept-source-agreements', '--disable-interactivity'
            )
            $p = Start-Process -FilePath $winget.Source -ArgumentList $arguments -Wait -PassThru -NoNewWindow
            return ($p.ExitCode -eq 0)
        }

        RestartExplorer = {
            $procs = @(Get-Process -Name 'explorer' -ErrorAction SilentlyContinue)
            foreach ($p in $procs) {
                try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch { }
            }
            if ($procs.Count -gt 0) { Start-Sleep -Milliseconds 1200 }
            Start-Process -FilePath 'explorer.exe' -ErrorAction SilentlyContinue
            return ($procs.Count -gt 0)
        }

        CreateRestorePoint = {
            param($Description)
            try { Enable-ComputerRestore -Drive "$env:SystemDrive\" -ErrorAction Stop } catch { }
            Checkpoint-Computer -Description $Description -RestorePointType 'MODIFY_SETTINGS' -ErrorAction Stop
            return $true
        }

        CreateShortcut = {
            param($Path, $TargetPath, $Arguments, $IconPath, $Description)
            $shell = New-Object -ComObject WScript.Shell
            $sc = $shell.CreateShortcut($Path)
            $sc.TargetPath = $TargetPath
            if ($Arguments) { $sc.Arguments = $Arguments }
            if ($IconPath) { $sc.IconLocation = $IconPath }
            if ($Description) { $sc.Description = $Description }
            $sc.WorkingDirectory = [System.IO.Path]::GetDirectoryName($TargetPath)
            $sc.Save()
            return $true
        }

        GetDesktopPath = { return [Environment]::GetFolderPath('Desktop') }

        WebView2Installed = {
            # A probe must never abort a module: any failure means "assume yes".
            try {
                $keys = @(
                    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
                    'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
                    'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
                )
                foreach ($k in $keys) {
                    $v = Get-RegValue -Key $k -Name 'pv'
                    if ($null -ne $v -and -not [string]::IsNullOrWhiteSpace([string]$v.Value)) { return $true }
                }
                return $false
            } catch {
                return $true
            }
        }

        OpenUrl = {
            param($Url)
            Start-Process $Url
            return $true
        }
    }
}

$script:System = New-NativeSystem

# ---------------------------------------------------------------------------
# Wallpaper backup / restore
# ---------------------------------------------------------------------------

function Get-WallpaperPath {
    $v = Get-RegValue -Key 'HKCU:\Control Panel\Desktop' -Name 'WallPaper'
    if ($null -eq $v) { return $null }
    $p = [string]$v.Value
    if ([string]::IsNullOrWhiteSpace($p)) { return $null }
    return $p
}

function Backup-Wallpaper {
    <# Copy the current wallpaper into the state dir so restore survives its deletion. #>
    $current = Get-WallpaperPath
    $info = [ordered]@{ OriginalPath = $current; BackupPath = $null }

    if (-not $current) {
        Write-Log (T 'Log.WallpaperNone') -Level Info
        return $info
    }
    if (-not (& $script:System.FileExists $current)) {
        Write-Log (T 'Log.WallpaperMissing' -Value $current) -Level Warn
        return $info
    }

    Ensure-Directory $script:BackupDir
    $ext = [System.IO.Path]::GetExtension($current)
    if (-not $ext) { $ext = '.jpg' }
    $dest = Join-Path $script:BackupDir ('wallpaper' + $ext)
    try {
        & $script:System.CopyFile $current $dest
        $info.BackupPath = $dest
        $size = 0
        $copied = Get-Item -LiteralPath $dest -ErrorAction SilentlyContinue
        if ($null -ne $copied) { $size = [long]$copied.Length }
        Write-Log (T 'Log.WallpaperBacked' -Value (Format-Bytes -Bytes $size)) -Level Info
    } catch {
        Write-Log (T 'Log.WallpaperBackupFailed' -Value $_.Exception.Message) -Level Warn
    }
    return $info
}

function Restore-Wallpaper {
    <# Put the backed-up wallpaper back, using the fit style we just restored. #>
    param($Wallpaper)

    if ($null -eq $Wallpaper) { return $false }

    # The user's own file wins: the copy in our state dir is only a fallback,
    # because it is the fallback that may still exist after the original moved.
    $source = $null
    if ($Wallpaper.OriginalPath -and (& $script:System.FileExists $Wallpaper.OriginalPath)) {
        $source = $Wallpaper.OriginalPath
    } elseif ($Wallpaper.BackupPath -and (& $script:System.FileExists $Wallpaper.BackupPath)) {
        $source = $Wallpaper.BackupPath
        Write-Log (T 'Log.WallpaperUsedBackup' -Value $source) -Level Warn
    }

    if (-not $source) {
        Write-Log (T 'Log.WallpaperGone') -Level Warn
        return $false
    }

    $style = Get-RegValue -Key 'HKCU:\Control Panel\Desktop' -Name 'WallpaperStyle'
    $tile  = Get-RegValue -Key 'HKCU:\Control Panel\Desktop' -Name 'TileWallpaper'
    $styleValue = if ($null -ne $style) { [string]$style.Value } else { '10' }
    $tileValue  = if ($null -ne $tile) { [string]$tile.Value } else { '0' }

    try {
        & $script:System.SetWallpaper $source $styleValue $tileValue
        Write-Log (T 'Log.WallpaperRestored') -Level Ok
        return $true
    } catch {
        Write-Log (T 'Log.WallpaperRestoreFailed' -Value $_.Exception.Message) -Level Warn
        return $false
    }
}

# ---------------------------------------------------------------------------
# State file
# ---------------------------------------------------------------------------

function Read-StateFile {
    <# Read and parse one journal file. $null when it is absent or unreadable. #>
    param([Parameter(Mandatory)][string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        Write-Log (T 'Log.StateUnreadable' -Value @($Path, $_.Exception.Message)) -Level Warn
        return $null
    }
}

function Get-SavedState {
    <#
        The journal to replay.

        The main file wins. If it is missing or unreadable - the exact state a
        crash leaves behind between "the old journal was moved aside" and "the
        new one is in place" - the .old copy written by Save-State is used
        instead, and put back as the main file so the next run is ordinary.
        Nothing is ever silently dropped for want of a file name.
    #>
    $state = Read-StateFile -Path $script:StateFile
    if ($null -ne $state) { return $state }

    $state = Read-StateFile -Path $script:StateOldFile
    if ($null -eq $state) { return $null }

    Write-Log (T 'Log.StateRecovered' -Value $script:StateOldFile) -Level Warn
    try {
        Copy-Item -LiteralPath $script:StateOldFile -Destination $script:StateFile -Force
    } catch {
        # Replaying the .old file is what matters; a failed copy only means the
        # next run has to recover it again.
        Write-Log (T 'Log.StateRecoveryUnpersisted' -Value $_.Exception.Message) -Level Warn
    }
    return $state
}

function Get-JournalCount {
    <# Count of one journaled collection on a state object, 0 when it is absent. #>
    param($State, [string]$Name)

    if ($null -eq $State) { return 0 }
    $value = $null
    try { $value = $State.$Name } catch { return 0 }
    if ($null -eq $value) { return 0 }
    return @($value).Count
}

function Test-JournalActive {
    <#
        Anything a restore would replay counts as an active journal - not just
        registry values, keys and files. A run that only installed packages
        (Seelen, TranslucentTB, Mica, PowerToys, Windhawk) changes no registry
        value at all, and it still must block a second apply.
    #>
    param($State)

    if ($null -eq $State) { return $false }
    foreach ($name in @('Values', 'Keys', 'Files', 'Packages')) {
        if ((Get-JournalCount -State $State -Name $name) -gt 0) { return $true }
    }
    # A wallpaper or a desktop shortcut we replaced is state we owe the user.
    $wallpaper = $null
    try { $wallpaper = $State.Wallpaper } catch { $wallpaper = $null }
    if ($null -ne $wallpaper) {
        if (-not [string]::IsNullOrWhiteSpace([string]$wallpaper.OriginalPath)) { return $true }
        if (-not [string]::IsNullOrWhiteSpace([string]$wallpaper.BackupPath)) { return $true }
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$State.Shortcut)) { return $true }

    # A journal that lists modules has work in it even if the collection is
    # empty, unless it is the explicit leftovers-only record of a partial run.
    if ((Get-JournalCount -State $State -Name 'Modules') -gt 0 -and -not $State.Partial) { return $true }
    return $false
}

function Save-State {
    param([Parameter(Mandatory)]$State)

    Ensure-Directory $script:StateDir
    $json = $State | ConvertTo-Json -Depth 10
    $tmp = $script:StateFile + '.tmp'
    $old = $script:StateOldFile

    # Write, then swap atomically where the file system allows it. The previous
    # journal is never deleted before its replacement is confirmed: it is either
    # kept by .NET's own backup copy (File.Replace) or copied aside first.
    [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    if (-not (Test-Path -LiteralPath $tmp)) { throw "Could not write $tmp" }

    if (Test-Path -LiteralPath $script:StateFile) {
        $swapped = $false
        try {
            # Atomic on NTFS: replaces the file and keeps the old one as $old.
            [System.IO.File]::Replace($tmp, $script:StateFile, $old)
            $swapped = $true
        } catch {
            $swapped = $false
        }
        if (-not $swapped) {
            # Fallback for file systems without an atomic replace: copy the old
            # journal aside first, then swap, and put it back if the swap fails.
            Copy-Item -LiteralPath $script:StateFile -Destination $old -Force
            try {
                Remove-Item -LiteralPath $script:StateFile -Force -ErrorAction Stop
                Move-Item -LiteralPath $tmp -Destination $script:StateFile -Force
            } catch {
                if (-not (Test-Path -LiteralPath $script:StateFile) -and (Test-Path -LiteralPath $old)) {
                    Copy-Item -LiteralPath $old -Destination $script:StateFile -Force
                }
                throw $_.Exception
            }
        }
    } else {
        Move-Item -LiteralPath $tmp -Destination $script:StateFile -Force
    }

    if (-not (Test-Path -LiteralPath $script:StateFile)) {
        throw "The journal was not written to $script:StateFile"
    }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
    Write-Log (T 'Log.StateSaved' -Value $script:StateFile) -Level Ok
}

function Clear-State {
    <#
        Delete the journal - and prove it is gone.

        The .old copy goes first: while it exists, Get-SavedState can bring the
        journal back to life, so leaving it behind after "restore complete" would
        resurrect the very state we just finished undoing. Both deletions use
        -ErrorAction Stop and both are verified; the function throws when a file
        survived, and Invoke-Restore then refuses to report success.
    #>
    # Step 1: the .old copy. If it will not go, stop here and touch nothing
    # else - state.json is the only complete journal on disk, and deleting it
    # while a stale .old survives would leave that stale copy as the only thing
    # a later run could find.
    if (Test-Path -LiteralPath $script:StateOldFile) {
        try {
            Remove-Item -LiteralPath $script:StateOldFile -Force -ErrorAction Stop
        } catch {
            Write-Log (T 'Log.StateClearFailed' -Value @($script:StateOldFile, $_.Exception.Message)) -Level Error
        }
        if (Test-Path -LiteralPath $script:StateOldFile) {
            Write-Log (T 'Log.StateKeptIntact' -Value $script:StateFile) -Level Warn
            throw (T 'Log.StateClearFailed' -Value @($script:StateOldFile, ''))
        }
    }

    # Step 2: only now the main journal, verified the same way.
    if (Test-Path -LiteralPath $script:StateFile) {
        try {
            Remove-Item -LiteralPath $script:StateFile -Force -ErrorAction Stop
        } catch {
            Write-Log (T 'Log.StateClearFailed' -Value @($script:StateFile, $_.Exception.Message)) -Level Error
        }
        if (Test-Path -LiteralPath $script:StateFile) {
            throw (T 'Log.StateClearFailed' -Value @($script:StateFile, ''))
        }
    }
}

# ---------------------------------------------------------------------------
# Modules
# ---------------------------------------------------------------------------

function Get-Modules {
    <#
        The whole feature set as data: id, label, detail, default state, winget
        ids and two scriptblocks. Nothing here touches WinForms, so all of it
        runs headless and can be exercised by the test suite.
    #>
    return @(
        @{
            Id       = 'core'
            Title    = (T 'Module.core.Title')
            Detail   = (T 'Module.core.Detail')
            Default  = $true
            Packages = @()
            # Keys and colours are literals here on purpose: this block runs much
            # later, when any local from Get-Modules would be long gone.
            Apply    = {
                $wall = Join-Path (Get-AppDataRoot) 'macOSify\wallpaper-sonoma.jpg'
                if (& $script:System.FileExists $script:WallpaperSource) {
                    & $script:System.CopyFile $script:WallpaperSource $wall
                    & $script:System.SetWallpaper $wall '10' '0'
                    Write-Log (T 'Log.WallpaperSet') -Level Ok
                } else {
                    # A missing asset must not take the rest of the module down.
                    Write-Log (T 'Log.WallpaperAssetMissing' -Value $script:WallpaperSource) -Level Warn
                }

                $personalize = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
                Set-TrackedValue -Key $personalize -Name 'AppsUseLightTheme'    -Kind 'DWord' -Value 0
                Set-TrackedValue -Key $personalize -Name 'SystemUsesLightTheme' -Kind 'DWord' -Value 0
                Set-TrackedValue -Key $personalize -Name 'EnableTransparency'   -Kind 'DWord' -Value 1
                Write-Log (T 'Log.DarkMode') -Level Ok

                $macBlue = ConvertTo-AbgrColor -R 0x0A -G 0x84 -B 0xFF
                $dwm = 'HKCU:\Software\Microsoft\Windows\DWM'
                Set-TrackedValue -Key $dwm -Name 'AccentColor'         -Kind 'DWord' -Value $macBlue
                Set-TrackedValue -Key $dwm -Name 'AccentColorInactive' -Kind 'DWord' -Value $macBlue
                Set-TrackedValue -Key $dwm -Name 'ColorPrevalence'     -Kind 'DWord' -Value 1
                Write-Log (T 'Log.Accent' -Value $macBlue) -Level Ok
            }
            Revert   = $null
        }

        @{
            Id       = 'taskbar'
            Title    = (T 'Module.taskbar.Title')
            Detail   = (T 'Module.taskbar.Detail')
            Default  = $true
            Packages = @()
            Apply    = {
                $advanced  = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced'
                $searchKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Search'
                Set-TrackedValue -Key $advanced  -Name 'TaskbarAl'            -Kind 'DWord' -Value 1
                Set-TrackedValue -Key $advanced  -Name 'TaskbarDa'            -Kind 'DWord' -Value 0
                Set-TrackedValue -Key $advanced  -Name 'TaskbarMn'            -Kind 'DWord' -Value 0
                Set-TrackedValue -Key $advanced  -Name 'ShowTaskViewButton'   -Kind 'DWord' -Value 0
                Set-TrackedValue -Key $searchKey -Name 'SearchboxTaskbarMode' -Kind 'DWord' -Value 1
                Write-Log (T 'Log.Taskbar') -Level Ok
            }
            Revert   = $null
        }

        @{
            Id           = 'seelen'
            Title        = (T 'Module.seelen.Title')
            Detail       = (T 'Module.seelen.Detail')
            Default      = $true
            Packages     = @('Seelen.SeelenUI')
            NeedsWebView2 = $true
            Apply        = {
                if ($script:Options.SkipPackages) {
                    Write-Log (T 'Log.PackagesDisabled') -Level Warn
                } else {
                    $null = Install-TrackedPackage -PackageId 'Seelen.SeelenUI'
                    Write-Log (T 'Log.SeelenInstalled') -Level Ok
                }
                Write-Log (T 'Log.SeelenHint') -Level Warn
            }
            Revert       = $null
        }

        @{
            Id       = 'translucenttb'
            Title    = (T 'Module.translucenttb.Title')
            Detail   = (T 'Module.translucenttb.Detail')
            Default  = $true
            Packages = @('TranslucentTB.TranslucentTB')
            Apply    = {
                if ($script:Options.SkipPackages) {
                    Write-Log (T 'Log.PackagesDisabled') -Level Warn
                } else {
                    $null = Install-TrackedPackage -PackageId 'TranslucentTB.TranslucentTB'
                    Write-Log (T 'Log.TranslucentInstalled') -Level Ok
                }

                $cfgDir = Join-Path (Get-AppDataRoot) 'TranslucentTB'
                Ensure-Directory $cfgDir
                $cfg = Join-Path $cfgDir 'settings.json'
                if (Test-Path -LiteralPath $cfg) {
                    Write-Log (T 'Log.TranslucentKept') -Level Info
                } else {
                    $preset = [ordered]@{
                        desktop_appearance          = [ordered]@{ enabled = $true; accent = 'acrylic'; color = '#00000000' }
                        visible_window_appearance   = [ordered]@{ enabled = $true; accent = 'acrylic'; color = '#00000000' }
                        maximized_window_appearance = [ordered]@{ enabled = $true; accent = 'acrylic'; color = '#00000000' }
                        start_opened_appearance     = [ordered]@{ enabled = $true; accent = 'acrylic'; color = '#00000000' }
                    }
                    $json = $preset | ConvertTo-Json -Depth 5
                    # Journalled as "created by us": revert deletes it, and a
                    # user file that appears later is never touched.
                    Add-CreatedFile -Path $cfg
                    [System.IO.File]::WriteAllText($cfg, $json, (New-Object System.Text.UTF8Encoding($false)))
                    Write-Log (T 'Log.TranslucentPreset') -Level Ok
                }
            }
            Revert   = {
                # settings.json is only removed when this script created it; the
                # user's own configuration is left exactly as it is.
                $cfg = Join-Path (Get-AppDataRoot) 'TranslucentTB\settings.json'
                $ours = $false
                foreach ($f in $script:BackedFiles) {
                    if ($f.Path -eq $cfg -and -not $f.Existed) { $ours = $true }
                }
                if (-not $ours) {
                    if (Test-Path -LiteralPath $cfg) { Write-Log (T 'Log.TranslucentKept') -Level Info }
                    return
                }
                # Deleting the file is the restore's job (restore mode) or ours
                # (a plain revert): either way a failure must be visible, so the
                # error is not swallowed here. In restore mode the journal entry
                # is the single source of truth and does the removal, verified.
                $inRestore = (@($script:BackedFiles) | Where-Object { $_.Path -eq $cfg }).Count -gt 0
                if (-not $inRestore -and (Test-Path -LiteralPath $cfg)) {
                    Remove-Item -LiteralPath $cfg -Force -ErrorAction Stop
                    if (Test-Path -LiteralPath $cfg) { throw "Could not remove $cfg" }
                }
            }
        }

        @{
            Id       = 'mica'
            Title    = (T 'Module.mica.Title')
            Detail   = (T 'Module.mica.Detail')
            Default  = $true
            Packages = @('MicaForEveryone.MicaForEveryone')
            Apply    = {
                if ($script:Options.SkipPackages) {
                    Write-Log (T 'Log.PackagesDisabled') -Level Warn
                } else {
                    $null = Install-TrackedPackage -PackageId 'MicaForEveryone.MicaForEveryone'
                    Write-Log (T 'Log.MicaInstalled') -Level Ok
                }
                Write-Log (T 'Log.MicaHint') -Level Warn
            }
            Revert   = $null
        }

        @{
            Id       = 'powertoys'
            Title    = (T 'Module.powertoys.Title')
            Detail   = (T 'Module.powertoys.Detail')
            Default  = $false
            Packages = @('Microsoft.PowerToys')
            Apply    = {
                if ($script:Options.SkipPackages) {
                    Write-Log (T 'Log.PackagesDisabled') -Level Warn
                } else {
                    $null = Install-TrackedPackage -PackageId 'Microsoft.PowerToys'
                    Write-Log (T 'Log.PowerToysInstalled') -Level Ok
                }
            }
            Revert   = $null
        }

        @{
            Id       = 'windhawk'
            Title    = (T 'Module.windhawk.Title')
            Detail   = (T 'Module.windhawk.Detail')
            Default  = $false
            Packages = @('RamenSoftware.Windhawk')
            Apply    = {
                if ($script:Options.SkipPackages) {
                    Write-Log (T 'Log.PackagesDisabled') -Level Warn
                } else {
                    $null = Install-TrackedPackage -PackageId 'RamenSoftware.Windhawk'
                    Write-Log (T 'Log.WindhawkInstalled') -Level Ok
                }
            }
            Revert   = $null
        }
    )
}

function Get-ModuleById {
    param([Parameter(Mandatory)][string]$Id)
    foreach ($m in (Get-Modules)) {
        if ($m.Id -eq $Id) { return $m }
    }
    return $null
}

function Get-DefaultModuleIds {
    $ids = @()
    foreach ($m in (Get-Modules)) { if ($m.Default) { $ids += $m.Id } }
    return $ids
}

function Get-ValidModuleIds {
    $ids = @()
    foreach ($m in (Get-Modules)) { $ids += $m.Id }
    return $ids
}

function Resolve-ModuleIds {
    <# Turn a comma/space separated list into validated, de-duplicated ids. #>
    param([string]$List)

    if ([string]::IsNullOrWhiteSpace($List)) { return (Get-DefaultModuleIds) }

    $valid = @(Get-ValidModuleIds)
    $picked = @()
    foreach ($raw in ($List -split '[,; ]+')) {
        $id = $raw.Trim().ToLowerInvariant()
        if ($id -eq '') { continue }
        if ($valid -notcontains $id) {
            throw (T 'Error.UnknownModule' -Value @($id, ($valid -join ', ')))
        }
        if ($picked -notcontains $id) { $picked += $id }
    }
    if ($picked.Count -eq 0) { return (Get-DefaultModuleIds) }
    return $picked
}

# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------

function Invoke-Apply {
    <#
        Apply the selected modules. One failing module never stops the others.

        The journal of originals (values, keys, files, packages) is written to
        state.json. Re-applying while such a journal exists would overwrite the
        originals with the theme's own values, so that is refused unless -Merge
        is given - then the existing journal is kept and only extended.
    #>
    [CmdletBinding()]
    param(
        [string[]]$ModuleIds,
        [switch]$SkipRestorePoint,
        [switch]$SkipExplorerRestart,
        [bool]$CreateDesktopShortcut = $false,
        [switch]$Merge
    )

    $started = Get-Date
    if (-not $ModuleIds -or $ModuleIds.Count -eq 0) { $ModuleIds = Get-DefaultModuleIds }

    $existing = Get-SavedState
    $hasJournal = Test-JournalActive -State $existing

    if ($hasJournal -and -not $Merge) {
        # Refusing is the only honest option: writing on top of the journal
        # would turn "the user's original value" into "our theme value".
        Write-Log (T 'Log.ApplyRefused') -Level Error
        Write-Log (T 'Log.ApplyRefusedHint' -Value $script:StateFile) -Level Warn
        return @{
            Applied = @()
            Failed  = 0
            Blocked = $true
            Modules = @()
            Results = @()
            State   = $existing
            Elapsed = ((Get-Date) - $started)
        }
    }

    if ($hasJournal) {
        # -Merge: keep every recorded original, start empty only where there is
        # no state yet, and never drop a package we installed earlier.
        $script:BackedValues    = New-Object System.Collections.ArrayList
        foreach ($v in @($existing.Values)) { [void]$script:BackedValues.Add($v) }
        $script:BackedKeys      = New-Object System.Collections.ArrayList
        foreach ($k in @($existing.Keys)) { [void]$script:BackedKeys.Add($k) }
        $script:BackedFiles     = New-Object System.Collections.ArrayList
        foreach ($f in @($existing.Files)) { [void]$script:BackedFiles.Add($f) }
        $script:AppliedPackages = New-Object System.Collections.ArrayList
        foreach ($p in @($existing.Packages)) { [void]$script:AppliedPackages.Add($p) }
        $script:AppliedModules  = New-Object System.Collections.ArrayList
        foreach ($m in @($existing.Modules)) { [void]$script:AppliedModules.Add($m) }
        $script:WallpaperInfo   = $existing.Wallpaper
        $script:CreatedShortcut = $existing.Shortcut
        Write-Log (T 'Log.MergeJournal' -Value @(@($script:BackedValues).Count, @($script:BackedKeys).Count)) -Level Warn
    } else {
        $script:BackedValues    = New-Object System.Collections.ArrayList
        $script:BackedKeys      = New-Object System.Collections.ArrayList
        $script:BackedFiles     = New-Object System.Collections.ArrayList
        $script:AppliedModules  = New-Object System.Collections.ArrayList
        $script:AppliedPackages = New-Object System.Collections.ArrayList
        $script:WallpaperInfo   = $null
        $script:CreatedShortcut = $null
    }

    Write-Log (T 'Log.Started' -Value @($script:AppName, $script:AppVersion)) -Level Step
    Write-Log (T 'Log.Selected' -Value ($ModuleIds -join ', ')) -Level Info

    if (-not $SkipRestorePoint) {
        Write-Log (T 'Log.CreatingRestorePoint') -Level Step
        try {
            $null = & $script:System.CreateRestorePoint ("$script:AppName before applying the theme")
            Write-Log (T 'Log.RestorePointCreated') -Level Ok
        } catch {
            Write-Log (T 'Log.NoRestorePoint' -Value $_.Exception.Message) -Level Warn
        }
    }

    Write-Log (T 'Log.BackingUp') -Level Step
    if ($null -ne $script:WallpaperInfo) {
        # Keep the original one: it is the state a restore has to return to.
        $wallpaper = $script:WallpaperInfo
    } else {
        $wallpaper = Backup-Wallpaper
        $script:WallpaperInfo = $wallpaper
    }

    $results = @()
    foreach ($id in $ModuleIds) {
        $module = Get-ModuleById -Id $id
        if ($null -eq $module) {
            $results += @{ Id = $id; Status = 'skipped'; Message = 'unknown module' }
            continue
        }

        Write-Log $module.Title -Level Step
        try {
            if ($module.ContainsKey('NeedsWebView2') -and $module.NeedsWebView2) {
                if (-not (& $script:System.WebView2Installed)) {
                    Write-Log (T 'Log.WebView2Missing') -Level Warn
                }
            }
            $null = & $module.Apply
            if (@($script:AppliedModules) -notcontains $id) { [void]$script:AppliedModules.Add($id) }
            $results += @{ Id = $id; Status = 'ok'; Message = '' }
        } catch {
            # A module that threw may still have changed the system: keep it in
            # the journal so the restore undoes whatever it managed to do.
            if (@($script:AppliedModules) -notcontains $id) { [void]$script:AppliedModules.Add($id) }
            $message = $_.Exception.Message
            Write-Log (T 'Log.ModuleFailed' -Value @($module.Title, $message)) -Level Error
            $results += @{ Id = $id; Status = 'failed'; Message = $message }
        }
    }

    if ($CreateDesktopShortcut) {
        try {
            $desktop = & $script:System.GetDesktopPath
            $lnk = Join-Path $desktop ("{0}.lnk" -f $script:AppName)
            $target = Join-Path $script:ScriptRoot 'Launch.cmd'
            if (& $script:System.FileExists $lnk) {
                # Never overwrite a shortcut the user made themselves.
                Write-Log (T 'Log.ShortcutExists' -Value $lnk) -Level Warn
            } elseif (& $script:System.FileExists $target) {
                $null = & $script:System.CreateShortcut $lnk $target '' '' "$script:AppName - macOS look for Windows"
                $script:CreatedShortcut = $lnk
                Write-Log (T 'Log.ShortcutCreated' -Value $lnk) -Level Ok
            } else {
                Write-Log (T 'Log.ShortcutSkipped' -Value $target) -Level Warn
            }
        } catch {
            Write-Log (T 'Log.ShortcutSkippedReason' -Value $_.Exception.Message) -Level Warn
        }
    }

    $state = [ordered]@{
        App       = $script:AppName
        Version   = $script:AppVersion
        StateVer  = $script:StateVersion
        AppliedAt = $started.ToString('o')
        Modules   = @($script:AppliedModules)
        Packages  = @($script:AppliedPackages)
        Wallpaper = $wallpaper
        Values    = @($script:BackedValues)
        Keys      = @($script:BackedKeys)
        Files     = @($script:BackedFiles)
        Shortcut  = $script:CreatedShortcut
    }
    Save-State -State $state

    if (-not $SkipExplorerRestart) {
        Write-Log (T 'Log.RestartingExplorer') -Level Step
        try {
            $null = & $script:System.RestartExplorer
            Write-Log (T 'Log.ExplorerRestarted') -Level Ok
        } catch {
            Write-Log (T 'Log.ExplorerFailed' -Value $_.Exception.Message) -Level Warn
        }
    }

    $failed = @($results | Where-Object { $_.Status -eq 'failed' })
    if ($failed.Count -gt 0) {
        Write-Log (T 'Log.FinishedAttention' -Value $failed.Count) -Level Warn
    } else {
        Write-Log (T 'Log.Finished') -Level Ok
    }

    return @{
        Applied = @($results | Where-Object { $_.Status -eq 'ok' } | ForEach-Object { $_.Id })
        Failed  = $failed.Count
        Blocked = $false
        # Modules is the historical name for the same list; both are kept.
        Modules = $results
        Results = $results
        State   = $state
        Elapsed = ((Get-Date) - $started)
    }
}

# ---------------------------------------------------------------------------
# Restore
# ---------------------------------------------------------------------------

function Invoke-Restore {
    <#
        Undo Invoke-Apply: uninstall the packages we installed, undo module side
        effects, delete files and shortcuts we created, write the journaled
        registry originals back and drop the keys we created.

        The journal is only thrown away when every step verified clean. If
        anything failed, state.json stays (with the leftovers marked) so the user
        can run restore again - and the caller gets a non-zero result.
    #>
    [CmdletBinding()]
    param()

    $result = @{
        RemovedPackages = 0
        RestoredValues  = 0
        RemovedValues   = 0
        RestoredFiles   = 0
        RemovedKeys     = 0
        Wallpaper       = $false
        Errors          = @()
        Messages        = @()
        StateKept       = $false
        Complete        = $false
    }

    Write-Log (T 'Log.Restoring') -Level Step

    $state = Get-SavedState
    if ($null -eq $state) {
        Write-Log (T 'Log.NoBackup') -Level Warn
        $result.Complete = $true
        return $result
    }

    # Anything the journal cannot describe (a state file from an older build)
    # is reported instead of silently ignored.
    $journalVersion = 0
    try { $journalVersion = [int]$state.StateVer } catch { $journalVersion = 0 }
    if ($journalVersion -lt $script:StateVersion) {
        Write-Log (T 'Log.LegacyState' -Value $script:StateFile) -Level Warn
    }

    # 1. packages we installed ourselves
    $packages = @()
    if ($null -ne $state.Packages) { $packages = @($state.Packages) }
    $packagesLeft = @()
    foreach ($pkg in $packages) {
        if ([string]::IsNullOrWhiteSpace([string]$pkg)) { continue }
        Write-Log (T 'Log.Uninstalling' -Value $pkg) -Level Step
        try {
            # Already gone is a success: the journal repeats after a partial run
            # and the package may have been removed by the previous attempt.
            $alreadyGone = -not (& $script:System.IsPackageInstalled $pkg)
            if (& $script:System.UninstallPackage $pkg) {
                if (-not $alreadyGone -and (& $script:System.IsPackageInstalled $pkg)) {
                    # winget said yes but the package is still listed: report it
                    # rather than claiming the step is done.
                    Write-Log (T 'Log.UninstallSoftFailed' -Value $pkg) -Level Warn
                    $packagesLeft += $pkg
                    $result.Errors += $pkg
                    continue
                }
                $result.RemovedPackages++
            } else {
                Write-Log (T 'Log.UninstallSoftFailed' -Value $pkg) -Level Warn
                $packagesLeft += $pkg
                $result.Errors += $pkg
            }
        } catch {
            Write-Log (T 'Log.UninstallFailed' -Value @($pkg, $_.Exception.Message)) -Level Warn
            $packagesLeft += $pkg
            $result.Errors += $pkg
        }
    }

    # 2. module specific cleanup (e.g. the TranslucentTB preset we created)
    $applied = @()
    if ($null -ne $state.Modules) { $applied = @($state.Modules) }
    foreach ($id in $applied) {
        $module = Get-ModuleById -Id $id
        if ($null -ne $module -and $null -ne $module.Revert) {
            try {
                $null = & $module.Revert
            } catch {
                Write-Log (T 'Log.CleanupFailed' -Value @($id, $_.Exception.Message)) -Level Warn
                $result.Errors += $id
            }
        }
    }

    # 3. files we created or replaced (TranslucentTB preset, anything else)
    $files = @()
    if ($null -ne $state.Files) { $files = @($state.Files) }
    $filesLeft = @()
    foreach ($entry in $files) {
        try {
            # Restore-BackedFile verifies with the file system and throws when
            # the file did not actually change, so a silent failure can never
            # be counted as a finished step.
            $null = Restore-BackedFile -Entry $entry
            if ($entry.Existed) { $result.RestoredFiles++ }
        } catch {
            Write-Log (T 'Log.FileRestoreFailed' -Value @($entry.Path, $_.Exception.Message)) -Level Warn
            $filesLeft += ([ordered]@{ Path = $entry.Path; Existed = $entry.Existed; Content = $entry.Content })
            $result.Errors += [string]$entry.Path
        }
    }

    # 4. the desktop shortcut - only the one we made
    $shortcutPath = [string]$state.Shortcut
    if (-not [string]::IsNullOrWhiteSpace($shortcutPath)) {
        try {
            $null = & $script:System.DeleteFile $shortcutPath
            Write-Log (T 'Log.ShortcutRemoved') -Level Ok
        } catch {
            Write-Log (T 'Log.ShortcutRemoveFailed' -Value $_.Exception.Message) -Level Warn
            $result.Errors += [string]$state.Shortcut
        }
    }

    # 5. registry values, newest first. (Before the wallpaper, so the fit style
    #    we read afterwards is the original one.) Every value is verified after
    #    the write, so a silent no-op cannot pass for a restore.
    $values = @()
    if ($null -ne $state.Values) { $values = @($state.Values) }
    $ordered = @($values)
    [Array]::Reverse($ordered)
    $valuesLeft = @()
    foreach ($entry in $ordered) {
        try {
            $null = Restore-BackedValue -Entry $entry
            if (-not (Test-BackedValue -Entry $entry)) {
                throw 'the registry still reports the theme value'
            }
            if ($entry.Existed) { $result.RestoredValues++ } else { $result.RemovedValues++ }
        } catch {
            Write-Log (T 'Log.ValueRestoreFailed' -Value @($entry.Key, $entry.Name, $_.Exception.Message)) -Level Warn
            $valuesLeft += $entry
            $result.Errors += ('{0}\{1}' -f $entry.Key, $entry.Name)
        }
    }
    if ($values.Count -gt 0 -and $valuesLeft.Count -eq 0) {
        Write-Log (T 'Log.RegistryRestored' -Value @($result.RestoredValues, $result.RemovedValues)) -Level Ok
    }

    # 6. keys we created. A key is only removed when it is empty again: if it
    #    holds values we did not journal, or subkeys added since, it belongs to
    #    somebody else now and is left alone. Removal is verified by the
    #    registry adapter, and a failed removal stays in the journal.
    $keys = @()
    if ($null -ne $state.Keys) { $keys = @($state.Keys) }
    $keysLeft = @()
    foreach ($k in $keys) {
        $keyPath = [string]$k.Key

        $inUse = $false
        foreach ($left in $valuesLeft) {
            if ([string]$left.Key -eq $keyPath) { $inUse = $true }
        }
        if ($inUse) {
            $keysLeft += $k
            continue
        }

        $names = @()
        $subKeys = @()
        try {
            $names = @(& $script:Registry.GetValueNames $keyPath)
            $subKeys = @(& $script:Registry.GetSubKeyNames $keyPath)
        } catch {
            Write-Log (T 'Log.KeyKept' -Value $keyPath) -Level Warn
            $keysLeft += $k
            continue
        }
        if ($names.Count -gt 0 -or $subKeys.Count -gt 0) {
            # New data appeared (another program, or the user): only our own
            # values are ours to delete, and they already are.
            Write-Log (T 'Log.KeyHasData' -Value @($keyPath, $names.Count)) -Level Info
            $keysLeft += $k
            $result.Messages += (T 'Log.KeyHasData' -Value @($keyPath, $names.Count))
            continue
        }

        try {
            & $script:Registry.RemoveKey $keyPath
            if (& $script:Registry.KeyExists $keyPath) { throw 'the key is still present' }
            $result.RemovedKeys++
        } catch {
            Write-Log (T 'Log.KeyRemoveFailed' -Value @($keyPath, $_.Exception.Message)) -Level Warn
            $keysLeft += $k
            $result.Errors += $keyPath
        }
    }

    # 7. wallpaper: the user's original path first, our copy only as fallback.
    #    "There was no original wallpaper" is not a failure; "there was one and
    #    it could not be put back" is, and it must keep the journal.
    if ($null -ne $state.Wallpaper) {
        $hadWallpaper = -not [string]::IsNullOrWhiteSpace([string]$state.Wallpaper.OriginalPath)
        $result.Wallpaper = Restore-Wallpaper -Wallpaper $state.Wallpaper
        if (-not $result.Wallpaper) {
            if ($hadWallpaper) {
                $result.Errors += (T 'Log.WallpaperRestoreFailed' -Value ([string]$state.Wallpaper.OriginalPath))
            } else {
                $result.Messages += (T 'Log.WallpaperGone')
            }
        }
    }

    $result.Errors = @($result.Errors)

    $clearFailed = $false
    if ($result.Errors.Count -eq 0) {
        try {
            Clear-State
            $result.Complete = $true
            Write-Log (T 'Log.RestoreComplete') -Level Ok
            return $result
        } catch {
            # The system is restored, but the journal could not be removed: an
            # honest "not complete" is the only safe answer, because the next run
            # would replay the journal it just failed to delete.
            Write-Log $_.Exception.Message -Level Error
            $result.Errors += (T 'Log.StateClearFailedShort')
            $clearFailed = $true
        }
    }

    # Partial restore: keep an honest, smaller journal with what is still left,
    # so running restore again finishes the job instead of forgetting it.
    $result.StateKept = $true
    $result.Messages += (T 'Log.RestorePartial' -Value $result.Errors.Count)
    Write-Log (T 'Log.RestorePartial' -Value $result.Errors.Count) -Level Warn
    Write-Log (T 'Log.RestorePartialHint' -Value $script:StateFile) -Level Warn

    if ($clearFailed) {
        # The journal is still on disk, complete. Shrinking it to "leftovers"
        # would be a second write that can fail and would discard the record of
        # everything already undone; instead it stays as it is, and replaying it
        # is safe because every step is idempotent and verified.
        Write-Log (T 'Log.StateKeptForReplay' -Value $script:StateFile) -Level Info
        return $result
    }

    $kept = [ordered]@{
        App       = $script:AppName
        Version   = $script:AppVersion
        StateVer  = $script:StateVersion
        AppliedAt = $state.AppliedAt
        Modules   = @($applied)
        Packages  = @($packagesLeft)
        Wallpaper = $state.Wallpaper
        Values    = @($valuesLeft)
        Keys      = @($keysLeft)
        Files     = @($filesLeft)
        Shortcut  = $state.Shortcut
        Partial   = $true
    }
    try {
        Save-State -State $kept
    } catch {
        Write-Log (T 'Log.StateSaveFailed' -Value $_.Exception.Message) -Level Error
    }
    return $result
}

# ---------------------------------------------------------------------------
# Update check
# ---------------------------------------------------------------------------

function Get-UpdateStatus {
    <# Ask GitHub for the newest release. Offline or no releases is normal. #>
    [CmdletBinding()]
    param([int]$TimeoutSeconds = 4)

    try {
        $headers = @{ 'User-Agent' = "$script:AppName/$script:AppVersion"; 'Accept' = 'application/vnd.github+json' }
        $release = Invoke-RestMethod -Uri $script:ReleasesApi -Headers $headers -TimeoutSec $TimeoutSeconds -UseBasicParsing
        $tag = [string]$release.tag_name
        if ([string]::IsNullOrWhiteSpace($tag)) {
            return @{ Status = 'none'; Message = (T 'Update.None') }
        }
        if ((Compare-AppVersion -Left $tag -Right $script:AppVersion) -gt 0) {
            return @{ Status = 'update'; Latest = $tag; Url = [string]$release.html_url; Message = (T 'Update.Available' -Value $tag) }
        }
        return @{ Status = 'current'; Latest = $tag; Message = (T 'Update.Current' -Value $script:AppVersion) }
    } catch {
        $message = $_.Exception.Message
        if ($message -match '404') {
            return @{ Status = 'none'; Message = (T 'Update.None') }
        }
        return @{ Status = 'error'; Message = (T 'Update.Unreachable' -Value $message) }
    }
}

# ---------------------------------------------------------------------------
# GUI
# ---------------------------------------------------------------------------

function New-RoundedRegion {
    <#
        A Region with rounded corners - for the frameless window and the pill
        buttons. Radius 0 gives a plain rectangle.
    #>
    param(
        [int]$Width,
        [int]$Height,
        [int]$Radius
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    if ($Radius -le 0) {
        $path.AddRectangle((New-Object System.Drawing.Rectangle(0, 0, $Width, $Height)))
    } else {
        $d = $Radius * 2
        $path.AddArc(0, 0, $d, $d, 180, 90)
        $path.AddArc(($Width - $d - 1), 0, $d, $d, 270, 90)
        $path.AddArc(($Width - $d - 1), ($Height - $d - 1), $d, $d, 0, 90)
        $path.AddArc(0, ($Height - $d - 1), $d, $d, 90, 90)
        $path.CloseFigure()
    }
    return (New-Object System.Drawing.Region($path))
}

function Update-SwitchSkin {
    <#
        Paint one macOS toggle: a pill track and a white knob. The state is not
        kept on the control - Tag carries the identifier, and the state lives in
        $script:GuiSelection - so one place decides what "on" means.
    #>
    param($Panel, [bool]$On)
    $w = $Panel.Width
    $h = $Panel.Height
    $g = $Panel.CreateGraphics()
    try {
        $g.SmoothingMode = 'AntiAlias'
        $g.Clear($Panel.Parent.BackColor)
        $track = if ($On) { $script:GuiAccent } else { $script:GuiStroke }
        $fill = New-Object System.Drawing.SolidBrush($track)
        $pill = New-Object System.Drawing.Drawing2D.GraphicsPath
        try {
            $d = $h - 1
            $pill.AddArc(0, 0, $d, $d, 90, 180)
            $pill.AddArc(($w - $d - 1), 0, $d, $d, 270, 180)
            $pill.CloseFigure()
            $g.FillPath($fill, $pill)
        } finally {
            $pill.Dispose()
            $fill.Dispose()
        }
        $knob = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        try {
            if ($On) {
                $g.FillEllipse($knob, ($w - $h + 2), 2, ($h - 4), ($h - 4))
            } else {
                $g.FillEllipse($knob, 2, 2, ($h - 4), ($h - 4))
            }
        } finally {
            $knob.Dispose()
        }
    } finally {
        $g.Dispose()
    }
}

function Get-SwitchState {
    param([string]$Id)
    if ($Id -eq 'shortcut') { return [bool]$script:GuiShortcut }
    if ($script:GuiSelection.ContainsKey($Id)) { return [bool]$script:GuiSelection[$Id] }
    return $true
}

function New-Switch {
    <#
        The macOS toggle. Tag carries the identifier; the state is looked up, so
        a switch and the list it edits cannot disagree.
    #>
    param(
        [int]$X,
        [int]$Y,
        [string]$Id
    )
    $panel = New-Object System.Windows.Forms.Panel
    $panel.Location = New-Object System.Drawing.Point($X, $Y)
    $panel.Size = New-Object System.Drawing.Size(40, 24)
    $panel.BackColor = [System.Drawing.Color]::Transparent
    $panel.Tag = $Id
    $panel.Cursor = 'Hand'
    $panel.Add_Paint({
        param($s, $e)
        Update-SwitchSkin -Panel $s -On (Get-SwitchState ([string]$s.Tag))
    })
    $panel.Add_Click({
        param($s, $e)
        $id = [string]$s.Tag
        if ($id -ne 'shortcut') {
            $script:GuiSelection[$id] = -not (Get-SwitchState $id)
        } else {
            $script:GuiShortcut = -not $script:GuiShortcut
        }
        $s.Invalidate()
        $s.Update()
        if ($null -ne $script:OnSwitchChanged) { & $script:OnSwitchChanged $id }
    })
    return $panel
}

function Show-GuiWindow {
    <#
        One window. Kept separate from Show-Gui so a language switch can close it
        and build a new one, instead of relabelling forty controls in place.
    #>
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    try {
        if (-not ('macOSify.Dpi' -as [type])) {
            Add-Type -Namespace macOSify -Name Dpi -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetProcessDPIAware();
'@
        }
        [void][macOSify.Dpi]::SetProcessDPIAware()
    } catch { }

    try {
        if (-not ('macOSify.Win' -as [type])) {
            Add-Type -Namespace macOSify -Name Win -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ReleaseCapture();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern int SendMessage(System.IntPtr hWnd, int Msg, int wParam, int lParam);
'@
        }
    } catch { }

    [System.Windows.Forms.Application]::EnableVisualStyles()

    $W = 980
    $H = 640
    $sidebarW = 280

    $bg      = [System.Drawing.Color]::FromArgb(28, 28, 30)
    $side    = [System.Drawing.Color]::FromArgb(35, 35, 38)
    $card    = [System.Drawing.Color]::FromArgb(42, 42, 45)
    $stroke  = [System.Drawing.Color]::FromArgb(58, 58, 62)
    $fg      = [System.Drawing.Color]::FromArgb(242, 242, 247)
    $muted   = [System.Drawing.Color]::FromArgb(152, 152, 159)
    $accent  = [System.Drawing.Color]::FromArgb(10, 132, 255)
    $green   = [System.Drawing.Color]::FromArgb(39, 201, 63)
    $amber   = [System.Drawing.Color]::FromArgb(255, 189, 46)
    $red     = [System.Drawing.Color]::FromArgb(255, 95, 86)
    $hover   = [System.Drawing.Color]::FromArgb(46, 46, 50)
    $picked  = [System.Drawing.Color]::FromArgb(56, 56, 61)

    $script:GuiAccent = $accent
    $script:GuiStroke = $stroke
    $script:GuiSide = $side
    $script:GuiHover = $hover
    $script:GuiPicked = $picked

    $fontUi    = New-Object System.Drawing.Font('Segoe UI', 9.5)
    $fontBig   = New-Object System.Drawing.Font('Segoe UI Semibold', 19)
    $fontSmall = New-Object System.Drawing.Font('Segoe UI', 8.5)
    $fontTitle = New-Object System.Drawing.Font('Segoe UI Semibold', 10)
    $fontMono  = New-Object System.Drawing.Font('Consolas', 8.5)

    $form = New-Object System.Windows.Forms.Form
    $form.Text = "$script:AppName $script:AppVersion"
    $form.ClientSize = New-Object System.Drawing.Size($W, $H)
    $form.StartPosition = 'CenterScreen'
    $form.BackColor = $bg
    $form.ForeColor = $fg
    $form.Font = $fontUi
    $form.FormBorderStyle = 'None'
    $form.MaximizeBox = $false
    $form.AutoScaleMode = 'None'
    $form.Region = New-RoundedRegion -Width $W -Height $H -Radius 14

    $appIcon = $null
    $iconPath = if ($script:ScriptRoot) { Join-Path $script:ScriptRoot 'assets\macosify.ico' } else { '' }
    if ($iconPath -and (Test-Path -LiteralPath $iconPath)) {
        try {
            $appIcon = New-Object System.Drawing.Icon($iconPath, 64, 64)
            $form.Icon = $appIcon
        } catch { }
    }

    # ---- sidebar ---------------------------------------------------------
    $left = New-Object System.Windows.Forms.Panel
    $left.Location = New-Object System.Drawing.Point(0, 0)
    $left.Size = New-Object System.Drawing.Size($sidebarW, $H)
    $left.BackColor = $side
    $form.Controls.Add($left)

    $traffic = @($red, $amber, $green)
    $trafficTips = @('Close', 'Minimize', 'Zoom')
    for ($i = 0; $i -lt 3; $i++) {
        $dot = New-Object System.Windows.Forms.Panel
        $dot.Location = New-Object System.Drawing.Point((18 + 20 * $i), 16)
        $dot.Size = New-Object System.Drawing.Size(12, 12)
        $dot.BackColor = $traffic[$i]
        $dot.Cursor = 'Hand'
        $dot.Region = New-RoundedRegion -Width 12 -Height 12 -Radius 6
        $dot.Tag = $trafficTips[$i]
        $dot.Add_Click({
            param($s, $e)
            if ($s.Tag -eq 'Close') { $s.FindForm().Close() }
            if ($s.Tag -eq 'Minimize') { $s.FindForm().WindowState = 'Minimized' }
        })
        $left.Controls.Add($dot)
    }

    $picIcon = New-Object System.Windows.Forms.PictureBox
    $picIcon.Location = New-Object System.Drawing.Point(20, 56)
    $picIcon.Size = New-Object System.Drawing.Size(56, 56)
    $picIcon.SizeMode = 'Zoom'
    $picIcon.BackColor = [System.Drawing.Color]::Transparent
    if ($null -ne $appIcon) {
        $picIcon.Image = (New-Object System.Drawing.Icon($iconPath, 64, 64)).ToBitmap()
    }
    $left.Controls.Add($picIcon)

    $lblApp = New-Object System.Windows.Forms.Label
    $lblApp.Text = $script:AppName
    $lblApp.Font = $fontTitle
    $lblApp.ForeColor = $fg
    $lblApp.AutoSize = $true
    $lblApp.BackColor = [System.Drawing.Color]::Transparent
    $lblApp.Location = New-Object System.Drawing.Point(86, 64)
    $left.Controls.Add($lblApp)

    $lblVer = New-Object System.Windows.Forms.LinkLabel
    $lblVer.Text = "v$script:AppVersion"
    $lblVer.Font = $fontSmall
    $lblVer.AutoSize = $true
    $lblVer.BackColor = [System.Drawing.Color]::Transparent
    $lblVer.LinkColor = $muted
    $lblVer.ActiveLinkColor = $accent
    $lblVer.LinkBehavior = 'NeverUnderline'
    $lblVer.Location = New-Object System.Drawing.Point(87, 86)
    $lblVer.Add_LinkClicked({ try { $null = & $script:System.OpenUrl $script:ProjectUrl } catch { } })
    $left.Controls.Add($lblVer)

    $lblSection = New-Object System.Windows.Forms.Label
    $lblSection.Text = (T 'Ui.ChooseModules')
    $lblSection.Font = $fontSmall
    $lblSection.ForeColor = $muted
    $lblSection.AutoSize = $true
    $lblSection.BackColor = [System.Drawing.Color]::Transparent
    $lblSection.Location = New-Object System.Drawing.Point(22, 134)
    $left.Controls.Add($lblSection)

    $modules = @(Get-Modules)
    $rows = New-Object System.Collections.ArrayList
    $firstId = ''
    $rowY = 158
    foreach ($m in $modules) {
        if ($firstId -eq '') { $firstId = $m.Id }
        if (-not $script:GuiSelection.ContainsKey($m.Id)) {
            $script:GuiSelection[$m.Id] = if ($null -ne $m.Default) { [bool]$m.Default } else { $true }
        }
        $row = New-Object System.Windows.Forms.Panel
        $row.Location = New-Object System.Drawing.Point(10, $rowY)
        $row.Size = New-Object System.Drawing.Size(($sidebarW - 20), 44)
        $row.BackColor = $side
        $row.Cursor = 'Hand'
        $row.Tag = $m.Id
        $left.Controls.Add($row)

        $lbl = New-Object System.Windows.Forms.Label
        $lbl.Text = $m.Title
        $lbl.Font = $fontUi
        $lbl.ForeColor = $fg
        $lbl.AutoSize = $true
        $lbl.BackColor = [System.Drawing.Color]::Transparent
        $lbl.Location = New-Object System.Drawing.Point(12, 13)
        $lbl.Tag = $m.Id
        $row.Controls.Add($lbl)

        $switch = New-Switch -X 214 -Y 10 -Id $m.Id
        $row.Controls.Add($switch)

        $lbl.Add_Click({
            param($s, $e)
            if ($null -ne $script:OnPick) { & $script:OnPick ([string]$s.Tag) }
        })
        $row.Add_Click({
            param($s, $e)
            if ($null -ne $script:OnPick) { & $script:OnPick ([string]$s.Tag) }
        })
        $row.Add_MouseEnter({
            param($s, $e)
            if ([string]$s.Tag -ne [string]$script:CurrentModule) { $s.BackColor = $script:GuiHover }
        })
        $row.Add_MouseLeave({
            param($s, $e)
            if ([string]$s.Tag -ne [string]$script:CurrentModule) { $s.BackColor = $script:GuiSide }
        })

        [void]$rows.Add(@{ Id = $m.Id; Panel = $row; Label = $lbl; Switch = $switch })
        $rowY += 48
    }

    $left.Add_MouseDown({
        param($s, $e)
        try {
            [void][macOSify.Win]::ReleaseCapture()
            [void][macOSify.Win]::SendMessage($s.FindForm().Handle, 0xA1, 2, 0)
        } catch { }
    })

    # ---- content ---------------------------------------------------------
    $contentX = $sidebarW + 32
    $contentW = $W - $contentX - 32

    $title = New-Object System.Windows.Forms.Label
    $title.Font = $fontBig
    $title.ForeColor = $fg
    $title.AutoSize = $false
    $title.Size = New-Object System.Drawing.Size($contentW, 40)
    $title.Location = New-Object System.Drawing.Point($contentX, 50)
    $form.Controls.Add($title)

    $detail = New-Object System.Windows.Forms.Label
    $detail.Font = $fontUi
    $detail.ForeColor = $muted
    $detail.AutoSize = $false
    $detail.Size = New-Object System.Drawing.Size($contentW, 44)
    $detail.Location = New-Object System.Drawing.Point(($contentX + 2), 92)
    $form.Controls.Add($detail)

    $cardPanel = New-Object System.Windows.Forms.Panel
    $cardPanel.Location = New-Object System.Drawing.Point($contentX, 150)
    $cardPanel.Size = New-Object System.Drawing.Size($contentW, 128)
    $cardPanel.BackColor = $card
    $cardPanel.Region = New-RoundedRegion -Width $contentW -Height 128 -Radius 12
    $form.Controls.Add($cardPanel)

    $lblInclude = New-Object System.Windows.Forms.Label
    $lblInclude.Text = (T 'Ui.Include')
    $lblInclude.Font = $fontUi
    $lblInclude.ForeColor = $fg
    $lblInclude.AutoSize = $true
    $lblInclude.BackColor = [System.Drawing.Color]::Transparent
    $lblInclude.Location = New-Object System.Drawing.Point(18, 16)
    $cardPanel.Controls.Add($lblInclude)

    $lblIncludeHint = New-Object System.Windows.Forms.Label
    $lblIncludeHint.Text = (T 'Ui.IncludeHint')
    $lblIncludeHint.Font = $fontSmall
    $lblIncludeHint.ForeColor = $muted
    $lblIncludeHint.AutoSize = $true
    $lblIncludeHint.BackColor = [System.Drawing.Color]::Transparent
    $lblIncludeHint.Location = New-Object System.Drawing.Point(18, 38)
    $cardPanel.Controls.Add($lblIncludeHint)

    $switchInclude = New-Switch -X ($contentW - 58) -Y 20 -Id '__include'
    $cardPanel.Controls.Add($switchInclude)

    $sep = New-Object System.Windows.Forms.Panel
    $sep.Location = New-Object System.Drawing.Point(18, 68)
    $sep.Size = New-Object System.Drawing.Size(($contentW - 36), 1)
    $sep.BackColor = $stroke
    $cardPanel.Controls.Add($sep)

    $lblShortcut = New-Object System.Windows.Forms.Label
    $lblShortcut.Text = (T 'Ui.AddShortcut')
    $lblShortcut.Font = $fontUi
    $lblShortcut.ForeColor = $fg
    $lblShortcut.AutoSize = $true
    $lblShortcut.BackColor = [System.Drawing.Color]::Transparent
    $lblShortcut.Location = New-Object System.Drawing.Point(18, 86)
    $cardPanel.Controls.Add($lblShortcut)

    $swShortcut = New-Switch -X ($contentW - 58) -Y 82 -Id 'shortcut'
    $cardPanel.Controls.Add($swShortcut)

    $logBox = New-Object System.Windows.Forms.RichTextBox
    $logBox.Location = New-Object System.Drawing.Point($contentX, 294)
    $logBox.Size = New-Object System.Drawing.Size($contentW, 212)
    $logBox.BackColor = [System.Drawing.Color]::FromArgb(22, 22, 24)
    $logBox.ForeColor = $muted
    $logBox.BorderStyle = 'None'
    $logBox.Font = $fontMono
    $logBox.ReadOnly = $true
    $logBox.ScrollBars = 'Vertical'
    $logBox.DetectUrls = $false
    $form.Controls.Add($logBox)

    $script:LogBox = $logBox
    $script:OnLog = {
        param($line)
        $box = $script:LogBox
        if ($null -eq $box) { return }
        if ($box.TextLength -gt 60000) { $box.Clear() }
        $box.AppendText($line + "`r`n")
        $box.SelectionStart = $box.TextLength
        $box.ScrollToCaret()
        [System.Windows.Forms.Application]::DoEvents()
    }

    # ---- footer ----------------------------------------------------------
    $status = New-Object System.Windows.Forms.Label
    $status.Text = ''
    $status.Font = $fontSmall
    $status.ForeColor = $muted
    $status.AutoSize = $false
    $status.Size = New-Object System.Drawing.Size(($contentW - 400), 20)
    $status.Location = New-Object System.Drawing.Point(($contentX + 2), 532)
    $form.Controls.Add($status)

    $btnRestore = New-Object System.Windows.Forms.Button
    $btnRestore.Text = (T 'Ui.Restore')
    $btnRestore.Size = New-Object System.Drawing.Size(168, 36)
    $btnRestore.Location = New-Object System.Drawing.Point(($W - 32 - 164 - 12 - 168), 556)
    $btnRestore.FlatStyle = 'Flat'
    $btnRestore.BackColor = $card
    $btnRestore.ForeColor = $fg
    $btnRestore.FlatAppearance.BorderSize = 0
    $btnRestore.Font = $fontUi
    $btnRestore.Cursor = 'Hand'
    $btnRestore.Region = New-RoundedRegion -Width 168 -Height 36 -Radius 9
    $form.Controls.Add($btnRestore)

    $btnApply = New-Object System.Windows.Forms.Button
    $btnApply.Text = (T 'Ui.Apply')
    $btnApply.Size = New-Object System.Drawing.Size(164, 36)
    $btnApply.Location = New-Object System.Drawing.Point(($W - 32 - 164), 556)
    $btnApply.FlatStyle = 'Flat'
    $btnApply.BackColor = $accent
    $btnApply.ForeColor = [System.Drawing.Color]::White
    $btnApply.FlatAppearance.BorderSize = 0
    $btnApply.Font = $fontTitle
    $btnApply.Cursor = 'Hand'
    $btnApply.Region = New-RoundedRegion -Width 164 -Height 36 -Radius 9
    $form.Controls.Add($btnApply)

    $linkLang = New-Object System.Windows.Forms.LinkLabel
    $linkLang.Text = (Get-LangLabel (Get-NextLangCode))
    $linkLang.Font = $fontSmall
    $linkLang.AutoSize = $true
    $linkLang.BackColor = [System.Drawing.Color]::Transparent
    $linkLang.LinkColor = $muted
    $linkLang.ActiveLinkColor = $accent
    $linkLang.LinkBehavior = 'NeverUnderline'
    $linkLang.Location = New-Object System.Drawing.Point(20, ($H - 34))
    $linkLang.Add_LinkClicked({
        $script:GuiRestartLang = (Get-NextLangCode)
        $script:GuiRestart = $true
        if ($null -ne $script:GuiForm) { $script:GuiForm.Close() }
    })
    $left.Controls.Add($linkLang)

    # ---- behaviour -------------------------------------------------------
    $script:CurrentModule = $firstId
    $script:GuiRows = $rows
    $script:GuiForm = $form

    $script:OnPick = {
        param($id)
        $script:CurrentModule = $id
        foreach ($r in $script:GuiRows) {
            if ($r.Id -eq $id) {
                $r.Panel.BackColor = $script:GuiPicked
            } else {
                $r.Panel.BackColor = $script:GuiSide
            }
        }
        $m = Get-ModuleById $id
        if ($null -ne $m) {
            $script:GuiForm.Controls[0].Tag = $null
            & $script:SetHeading $m.Title $m.Detail
        }
        $script:GuiForm.Refresh()
    }

    $script:SetHeading = {
        param($text, $sub)
        $script:HeadingText = $text
        $script:HeadingSub = $sub
        $script:HeadingLabel.Text = $text
        $script:HeadingDetail.Text = $sub
    }
    $script:HeadingLabel = $title
    $script:HeadingDetail = $detail

    $script:OnSwitchChanged = {
        param($id)
        if ($id -eq 'shortcut') { return }
        $on = [bool]$script:GuiSelection[$id]
        foreach ($r in $script:GuiRows) {
            if ($r.Id -eq $id) { $r.Switch.Invalidate(); $r.Switch.Update() }
        }
        if ($id -eq [string]$script:CurrentModule) {
            $switchInclude.Invalidate()
            $switchInclude.Update()
        }
        $n = 0
        foreach ($k in $script:GuiSelection.Keys) { if ($script:GuiSelection[$k]) { $n++ } }
        $status.ForeColor = $muted
        $status.Text = (T 'Ui.SelectedCount' -Value @($n, $script:GuiRows.Count))
    }

    # The card's switch edits the module currently on screen - one control, no
    # second copy of the state.
    $switchInclude.Tag = '__include'
    $switchInclude.Add_Click({
        param($s, $e)
        $id = [string]$script:CurrentModule
        if ($id -eq '') { return }
        $script:GuiSelection[$id] = -not [bool]$script:GuiSelection[$id]
        if ($null -ne $script:OnSwitchChanged) { & $script:OnSwitchChanged $id }
        $s.Invalidate()
        $s.Update()
    })

    & $script:OnPick $firstId
    & $script:OnSwitchChanged $firstId

    $btnApply.Add_Click({
        $selected = @()
        foreach ($r in $script:GuiRows) {
            if ([bool]$script:GuiSelection[$r.Id]) { $selected += $r.Id }
        }
        if ($selected.Count -eq 0) {
            [void][System.Windows.Forms.MessageBox]::Show((T 'Ui.SelectOne'), $script:AppName)
            return
        }
        $btnApply.Enabled = $false
        $btnRestore.Enabled = $false
        $status.ForeColor = $muted
        $status.Text = (T 'Ui.Working')
        $status.Refresh()
        try {
            $logBox.Clear()
            $script:Options.SkipPackages = $false
            $merge = $false
            if ($null -ne (Get-SavedState)) {
                $answer = [System.Windows.Forms.MessageBox]::Show(
                    (T 'Ui.ConfirmMerge'),
                    $script:AppName,
                    [System.Windows.Forms.MessageBoxButtons]::YesNo,
                    [System.Windows.Forms.MessageBoxIcon]::Warning)
                if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
                $merge = $true
            }
            $r = Invoke-Apply -ModuleIds $selected -CreateDesktopShortcut $script:GuiShortcut -Merge:$merge
            if ($r.Failed -gt 0) {
                $status.ForeColor = $amber
                $status.Text = (T 'Ui.NeedAttention' -Value $r.Failed)
            } else {
                $status.ForeColor = $green
                $status.Text = (T 'Ui.Done')
            }
        } catch {
            $status.ForeColor = $red
            $status.Text = (T 'Ui.WentWrong')
            Write-Log $_.Exception.Message -Level Error
        } finally {
            $btnApply.Enabled = $true
            $btnRestore.Enabled = $true
        }
    })

    $btnRestore.Add_Click({
        $answer = [System.Windows.Forms.MessageBox]::Show(
            (T 'Ui.ConfirmRestore'),
            $script:AppName,
            [System.Windows.Forms.MessageBoxButtons]::YesNo,
            [System.Windows.Forms.MessageBoxIcon]::Question)
        if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
        $btnApply.Enabled = $false
        $btnRestore.Enabled = $false
        $status.ForeColor = $muted
        $status.Text = (T 'Ui.Restoring')
        $status.Refresh()
        try {
            $logBox.Clear()
            $r = Invoke-Restore
            if ($r.Complete) {
                $status.ForeColor = $green
                $status.Text = (T 'Ui.Restored')
            } else {
                # Never say "restored" when the journal survived.
                $status.ForeColor = $amber
                $status.Text = (T 'Ui.RestoreIncomplete' -Value $r.Errors.Count)
            }
        } catch {
            $status.ForeColor = $red
            $status.Text = (T 'Ui.RestoreFailed')
            Write-Log $_.Exception.Message -Level Error
        } finally {
            $btnApply.Enabled = $true
            $btnRestore.Enabled = $true
        }
    })

    foreach ($drag in @($title, $detail)) {
        $drag.Add_MouseDown({
            param($s, $e)
            try {
                [void][macOSify.Win]::ReleaseCapture()
                [void][macOSify.Win]::SendMessage($s.FindForm().Handle, 0xA1, 2, 0)
            } catch { }
        })
    }

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 900
    $timer.Add_Tick({
        $timer.Stop()
        $u = Get-UpdateStatus
        if ($u.Status -eq 'update') {
            $lblVer.Text = "v$script:AppVersion -> $($u.Latest)"
            $lblVer.LinkColor = $amber
            $lblVer.Add_LinkClicked({ try { $null = & $script:System.OpenUrl $u.Url } catch { } })
        }
        Write-Log $u.Message -Level Info
    })
    $form.Add_Shown({ $timer.Start() })
    $form.Add_FormClosed({
        $script:OnLog = $null
        $script:LogBox = $null
        $script:OnPick = $null
        $script:OnSwitchChanged = $null
        $script:GuiForm = $null
    })

    Write-Log (T 'Ui.Ready' -Value @($script:AppName, $script:AppVersion)) -Level Info
    if ($Version) {
        # A way for CI to prove the window can be built without a human closing
        # it. The marker 20 says "the view started and is complete"; a failure
        # anywhere earlier exits with something else. The short delay leaves the
        # form on screen long enough to be seen, then closes it.
        $closer = New-Object System.Windows.Forms.Timer
        $closer.Interval = 4000
        $closer.Add_Tick({
            $closer.Stop()
            if ($null -ne $script:GuiForm) { $script:GuiForm.Close() }
        })
        $form.Add_Shown({ $closer.Start() })
        [void]$form.ShowDialog()
        $form.Dispose()
        exit 20
    }
    [void]$form.ShowDialog()
    $form.Dispose()
}

function Show-Gui {
    <#
        Window loop. A language switch closes the window and builds a new one in
        the other language, keeping the selection.
    #>
    if ($null -eq $script:GuiSelection) { $script:GuiSelection = @{} }
    if ($null -eq $script:GuiShortcut) { $script:GuiShortcut = $false }
    if ($null -eq $script:GuiRestart) { $script:GuiRestart = $false }

    while ($true) {
        $script:GuiRestart = $false
        $script:GuiRestartLang = ''
        Show-GuiWindow
        if (-not $script:GuiRestart) { break }
        if ($script:GuiRestartLang -ne '') {
            try { Import-Language $script:GuiRestartLang } catch { }
        }
    }
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

function Invoke-SelfTest {
    <#
        Build the whole window and take it down again, reporting what happened.

        This is how CI - and a user with a problem - can tell "the app runs" from
        "the app draws". It never changes the machine: nothing is applied and no
        elevation is requested. Every line goes to the console and to a file, so
        a packaged exe with no console still leaves evidence behind.
    #>
    $logFile = Join-Path ([System.IO.Path]::GetTempPath()) 'macosify-selftest.log'
    try { Set-Content -LiteralPath $logFile -Value '' -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
    $say = {
        param($Text)
        Write-Host $Text
        try { Add-Content -LiteralPath $logFile -Value $Text -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
    }

    & $say ("macOSify $script:AppVersion self-test")
    & $say ("root: $script:ScriptRoot")
    & $say ("compiled: " + (Test-Path Variable:\MacOSify_Compiled))

    try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        & $say 'ok WinForms'
    } catch {
        & $say "FAIL WinForms: $($_.Exception.Message)"
        return 2
    }

    $form = $null
    try {
        $form = New-Object System.Windows.Forms.Form
        $form.Text = "$script:AppName $script:AppVersion"
        $form.ClientSize = New-Object System.Drawing.Size(240, 120)
        $form.StartPosition = 'CenterScreen'
        $form.ShowInTaskbar = $false
        $form.Opacity = 0.01
        & $say 'ok form'
    } catch {
        & $say "FAIL form: $($_.Exception.Message)"
        return 3
    }

    try {
        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 900
        $timer.Add_Tick({
            $timer.Stop()
            if ($null -ne $script:SelfTestForm) { $script:SelfTestForm.Close() }
        })
        $form.Add_Shown({ $timer.Start() })
        $script:SelfTestForm = $form
        [void]$form.ShowDialog()
        & $say 'ok window shown and closed'
        return 0
    } catch {
        & $say "FAIL ShowDialog: $($_.Exception.Message)"
        return 4
    } finally {
        $script:SelfTestForm = $null
        try { $form.Dispose() } catch { }
    }
}

function Show-Version {
    Write-Host ''
    Write-Host ("  " + (T 'Cli.VersionLine' -Value @($script:AppName, $script:AppVersion))) -ForegroundColor Cyan
    Write-Host ("  " + (T 'Cli.Project' -Value $script:ProjectUrl)) -ForegroundColor Gray
    Write-Host ("  " + (T 'Cli.License')) -ForegroundColor Gray
    Write-Host ''
}

function Invoke-Elevation {
    <#
        Re-launch this script elevated, forwarding the switches we were given.

        Returns the child's exit code, or -1 when the user refused the UAC
        prompt. $null is never returned: the caller must be able to tell
        "refused" from "the elevated run failed".
    #>
    param([string[]]$Arguments)

    $exe = (Get-Process -Id $PID).Path
    if (-not $exe) { $exe = 'powershell.exe' }
    # Packaged as macOSify.exe (ps2exe) there is no script file to hand to
    # -File: the compiler defines $MacOSify_Compiled and the child gets the
    # switches directly.
    $argList = @()
    $compiled = (Test-Path Variable:\MacOSify_Compiled) -and $true
    if ($compiled) {
        $argList = @('-NoProfile') + $Arguments
    } else {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"") + $Arguments
    }
    try {
        # -Wait + -PassThru: without them we would print "done" while the
        # elevated window is still working, and lose its exit code.
        $p = Start-Process -FilePath $exe -Verb RunAs -ArgumentList $argList -Wait -PassThru
        if ($null -eq $p) { return 0 }
        return [int]$p.ExitCode
    } catch {
        Write-Host ("  " + (T 'Cli.ElevationCancelled' -Value $_.Exception.Message)) -ForegroundColor Yellow
        return -1
    }
}

function Wait-AtEnd {
    param([int]$ExitCode = 0)
    if ($KeepOpen) {
        Write-Host ''
        Read-Host (T 'Cli.PressEnter') | Out-Null
    }
    exit $ExitCode
}

function Get-ForwardedArguments {
    <#
        The switches an elevated child needs to do the same job. Every value is
        passed explicitly - a forgotten -Language used to make the elevated run
        switch back to the system language.
    #>
    $forward = @()
    if ($Apply)             { $forward += '-Apply' }
    if ($Restore)           { $forward += '-Restore' }
    if ($Only)              { $forward += '-Only'; $forward += $Only }
    if ($NoRestorePoint)    { $forward += '-NoRestorePoint' }
    if ($NoExplorerRestart) { $forward += '-NoExplorerRestart' }
    if ($Merge)             { $forward += '-Merge' }
    if ($KeepOpen)          { $forward += '-KeepOpen' }
    if ($Language)          { $forward += '-Language'; $forward += $Language }
    return $forward
}

function Invoke-Main {
    # Pick the interface language before anything is printed.
    if (Test-LangCode $Language) {
        $null = Import-Language -Code $Language
    } else {
        $null = Import-Language -Code (Get-SystemLanguage)
    }

    if ($Version) {
        Show-Version
        return 0
    }

    if ($SelfTest) {
        return (Invoke-SelfTest)
    }

    Write-Host ''
    Write-Host ('  ' + (T 'Cli.VersionLine' -Value @($script:AppName, "v$script:AppVersion"))) -ForegroundColor Cyan
    Write-Host ('  ' + (T 'Cli.Project' -Value $script:ProjectUrl)) -ForegroundColor DarkGray
    Write-Host ''

    if (-not (Test-Admin) -and -not $NoElevate) {
        Write-Host ('  ' + (T 'Cli.NeedAdmin')) -ForegroundColor Yellow
        $childCode = Invoke-Elevation -Arguments (Get-ForwardedArguments)
        if ($childCode -eq -1) {
            Write-Host ('  ' + (T 'Cli.ElevationRefused')) -ForegroundColor Red
            return 1
        }
        # The elevated run did the work; its exit code is the real result.
        return $childCode
    }

    if ($Restore) {
        $restored = Invoke-Restore
        if (-not $restored.Complete) {
            Write-Log (T 'Cli.RestoreIncomplete' -Value $restored.Errors.Count) -Level Error
            return 2
        }
        return 0
    }
    if ($Apply) {
        $ids = Resolve-ModuleIds -List $Only
        $result = Invoke-Apply -ModuleIds $ids -SkipRestorePoint:$NoRestorePoint -SkipExplorerRestart:$NoExplorerRestart -Merge:$Merge
        if ($result.Blocked) {
            Write-Log (T 'Log.ApplyRefusedHint' -Value $script:StateFile) -Level Warn
            return 3
        }
        if ($result.Failed -gt 0) { return 2 }
        return 0
    }

    Show-Gui
    return 0
}

# Dot-sourcing (tests) only defines functions; running the file does the work.
if ($MyInvocation.InvocationName -ne '.') {
    $script:exitCode = 0
    try {
        $script:exitCode = Invoke-Main
    } catch {
        Write-Log $_.Exception.Message -Level Error
        if ($_.ScriptStackTrace) { Write-Log $_.ScriptStackTrace -Level Info }
        $script:exitCode = 1
    }
    Wait-AtEnd -ExitCode $script:exitCode
}
