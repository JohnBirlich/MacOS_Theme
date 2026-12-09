#Requires -Version 5.1
<#
.SYNOPSIS
    macOSify - give Windows 10/11 a macOS look, and take it back off again.

.DESCRIPTION
    A small WinForms app (plus a CLI) that installs the free components behind a
    macOS-style desktop, applies the matching registry tweaks, and can undo
    everything.

    Nothing is changed until you press "Apply theme". Before any change, the
    current wallpaper and every registry value about to be touched are written
    to %LOCALAPPDATA%\macOSify\state.json, and "Restore Windows" replays that
    file in reverse.

.PARAMETER Apply
    Run headless with the default module set (no GUI).

.PARAMETER Restore
    Undo the last apply and exit.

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
    Skip System Restore point creation.

.PARAMETER NoExplorerRestart
    Do not restart Explorer at the end.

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
    [string]$Language = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

$script:AppName     = 'macOSify'
$script:AppVersion  = '1.2.0'
$script:ProjectUrl  = 'https://github.com/JohnBirlich/MacOS_Theme'
$script:IssuesUrl   = 'https://github.com/JohnBirlich/MacOS_Theme/issues/new/choose'
$script:ReleasesApi = 'https://api.github.com/repos/JohnBirlich/MacOS_Theme/releases/latest'

$script:ScriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Definition }
$script:WallpaperSource = Join-Path $script:ScriptRoot 'assets\wallpaper-sonoma.jpg'

$script:LogLines        = New-Object System.Collections.ArrayList
$script:OnLog           = $null
$script:BackedValues    = New-Object System.Collections.ArrayList
$script:BackedKeys      = New-Object System.Collections.ArrayList
$script:AppliedModules  = New-Object System.Collections.ArrayList
$script:AppliedPackages = New-Object System.Collections.ArrayList
$script:CreatedShortcut = $null
$script:Options         = @{ SkipPackages = $false; TrackWrites = $true }

# ---------------------------------------------------------------------------
# Localisation (English, Russian, German, Chinese, Japanese, Korean)
# ---------------------------------------------------------------------------
# Strings live in lang\<code>.txt next to this script: one Key=Text per line.
# {0}, {1} ... are filled in by T. Adding a language = adding a file; any code
# that has a file is accepted, and the shipped order below is what the EN | RU
# switch in the window cycles through.

$script:LangDir     = Join-Path $script:ScriptRoot 'lang'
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

        EnsureKey = {
            param($Key)
            if (Test-RegKey -Key $Key) { return }
            $k = Open-RegistryKey -Path $Key -Writable -Create
            if ($k) { $k.Dispose() }
        }

        RemoveKey = {
            param($Key)
            $parts = Split-RegistryPath -Key $Key
            if ($parts.SubKey -eq '') { return }
            $slash = $parts.SubKey.LastIndexOf('\')
            $parent = if ($slash -gt 0) { $parts.SubKey.Substring(0, $slash) } else { '' }
            $leaf = if ($slash -gt 0) { $parts.SubKey.Substring($slash + 1) } else { $parts.SubKey }

            $parentKey = if ($parent -eq '') { Open-RegistryKey -Path $parts.Hive -Writable } else { Open-RegistryKey -Path ("{0}:\{1}" -f $parts.Hive, $parent) -Writable }
            if ($null -eq $parentKey) { return }
            try { $parentKey.DeleteSubKeyTree($leaf, $false) } catch { } finally { $parentKey.Dispose() }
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
    param([string]$Id)
    foreach ($entry in $script:BackedValues) {
        if ($entry.Id -eq $Id) { return $entry }
    }
    return $null
}

function Set-TrackedValue {
    <#
        Write a registry value, recording its previous state exactly once.
        Existed = $false means restore must delete the value again, not write a
        made-up default.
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

    Set-RegValue -Key $Key -Name $Name -Kind $Kind -Value $Value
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
    if ($script:Options.TrackWrites) {
        $known = $false
        foreach ($k in $script:BackedKeys) {
            if ($k.Key -eq $Key) { $known = $true; break }
        }
        if (-not $known) { [void]$script:BackedKeys.Add([ordered]@{ Key = $Key; Existed = $false }) }
    }
    & $script:Registry.EnsureKey $Key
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
            param($PackageId)
            $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
            if (-not $winget) { return $false }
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

    $source = $null
    if ($Wallpaper.BackupPath -and (& $script:System.FileExists $Wallpaper.BackupPath)) {
        $source = $Wallpaper.BackupPath
    } elseif ($Wallpaper.OriginalPath -and (& $script:System.FileExists $Wallpaper.OriginalPath)) {
        $source = $Wallpaper.OriginalPath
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

function Get-SavedState {
    if (-not (Test-Path -LiteralPath $script:StateFile)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $script:StateFile -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        Write-Log (T 'Log.StateUnreadable' -Value $_.Exception.Message) -Level Warn
        return $null
    }
}

function Save-State {
    param([Parameter(Mandatory)]$State)

    Ensure-Directory $script:StateDir
    $json = $State | ConvertTo-Json -Depth 10
    $tmp = $script:StateFile + '.tmp'
    [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $script:StateFile) { Remove-Item -LiteralPath $script:StateFile -Force }
    Move-Item -LiteralPath $tmp -Destination $script:StateFile -Force
    Write-Log (T 'Log.StateSaved' -Value $script:StateFile) -Level Ok
}

function Clear-State {
    if (Test-Path -LiteralPath $script:StateFile) {
        Remove-Item -LiteralPath $script:StateFile -Force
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
                    & $script:System.InstallPackage 'Seelen.SeelenUI'
                    [void]$script:AppliedPackages.Add('Seelen.SeelenUI')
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
                    & $script:System.InstallPackage 'TranslucentTB.TranslucentTB'
                    [void]$script:AppliedPackages.Add('TranslucentTB.TranslucentTB')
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
                    [System.IO.File]::WriteAllText($cfg, ($preset | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
                    Write-Log (T 'Log.TranslucentPreset') -Level Ok
                }
            }
            Revert   = {
                $cfg = Join-Path (Get-AppDataRoot) 'TranslucentTB\settings.json'
                if (Test-Path -LiteralPath $cfg) { Remove-Item -LiteralPath $cfg -Force -ErrorAction SilentlyContinue }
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
                    & $script:System.InstallPackage 'MicaForEveryone.MicaForEveryone'
                    [void]$script:AppliedPackages.Add('MicaForEveryone.MicaForEveryone')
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
                    & $script:System.InstallPackage 'Microsoft.PowerToys'
                    [void]$script:AppliedPackages.Add('Microsoft.PowerToys')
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
                    & $script:System.InstallPackage 'RamenSoftware.Windhawk'
                    [void]$script:AppliedPackages.Add('RamenSoftware.Windhawk')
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
    <# Apply the selected modules. One failing module never stops the others. #>
    [CmdletBinding()]
    param(
        [string[]]$ModuleIds,
        [switch]$SkipRestorePoint,
        [switch]$SkipExplorerRestart,
        [bool]$CreateDesktopShortcut = $false
    )

    $started = Get-Date
    if (-not $ModuleIds -or $ModuleIds.Count -eq 0) { $ModuleIds = Get-DefaultModuleIds }

    $script:BackedValues    = New-Object System.Collections.ArrayList
    $script:BackedKeys      = New-Object System.Collections.ArrayList
    $script:AppliedModules  = New-Object System.Collections.ArrayList
    $script:AppliedPackages = New-Object System.Collections.ArrayList
    $script:CreatedShortcut = $null

    Write-Log (T 'Log.Started' -Value @($script:AppName, $script:AppVersion)) -Level Step
    Write-Log (T 'Log.Selected' -Value ($ModuleIds -join ', ')) -Level Info

    if ($null -ne (Get-SavedState)) {
        Write-Log (T 'Log.EarlierBackup') -Level Warn
    }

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
    $wallpaper = Backup-Wallpaper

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
            [void]$script:AppliedModules.Add($id)
            $results += @{ Id = $id; Status = 'ok'; Message = '' }
        } catch {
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
            if (& $script:System.FileExists $target) {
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
        AppliedAt = $started.ToString('o')
        Modules   = @($script:AppliedModules)
        Packages  = @($script:AppliedPackages)
        Wallpaper = $wallpaper
        Values    = @($script:BackedValues)
        Keys      = @($script:BackedKeys)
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
        Write-Log (T 'Log.AllDone') -Level Ok
    }

    return @{
        Modules = $results
        Failed  = $failed.Count
        State   = $state
        Elapsed = ((Get-Date) - $started)
    }
}

# ---------------------------------------------------------------------------
# Restore
# ---------------------------------------------------------------------------

function Invoke-Restore {
    <#
        Undo Invoke-Apply: uninstall packages, undo module side effects, restore
        the wallpaper, then write the backed-up registry values back in reverse
        order and delete keys we created.
    #>
    [CmdletBinding()]
    param()

    $result = @{
        RemovedPackages = 0
        RestoredValues  = 0
        RemovedValues   = 0
        Wallpaper       = $false
        Errors          = @()
    }

    Write-Log (T 'Log.Restoring') -Level Step

    $state = Get-SavedState
    if ($null -eq $state) {
        Write-Log (T 'Log.NoBackup') -Level Warn
        return $result
    }

    # 1. packages
    $packages = @()
    if ($null -ne $state.Packages) { $packages = @($state.Packages) }
    foreach ($pkg in $packages) {
        if ([string]::IsNullOrWhiteSpace([string]$pkg)) { continue }
        Write-Log (T 'Log.Uninstalling' -Value $pkg) -Level Step
        try {
            if (& $script:System.UninstallPackage $pkg) {
                $result.RemovedPackages++
            } else {
                Write-Log (T 'Log.UninstallSoftFailed' -Value $pkg) -Level Warn
            }
        } catch {
            Write-Log (T 'Log.UninstallFailed' -Value @($pkg, $_.Exception.Message)) -Level Warn
            $result.Errors += $pkg
        }
    }

    # 2. module specific cleanup (e.g. the TranslucentTB preset)
    $applied = @()
    if ($null -ne $state.Modules) { $applied = @($state.Modules) }
    foreach ($id in $applied) {
        $module = Get-ModuleById -Id $id
        if ($null -ne $module -and $null -ne $module.Revert) {
            try { $null = & $module.Revert } catch { Write-Log (T 'Log.CleanupFailed' -Value @($id, $_.Exception.Message)) -Level Warn }
        }
    }

    # 3. desktop shortcut
    if ($state.Shortcut) {
        try {
            $null = & $script:System.DeleteFile ([string]$state.Shortcut)
            Write-Log (T 'Log.ShortcutRemoved') -Level Ok
        } catch {
            Write-Log (T 'Log.ShortcutRemoveFailed' -Value $_.Exception.Message) -Level Warn
        }
    }

    # 4. registry values, newest first. (Before the wallpaper, so the fit style
    #    we read afterwards is the original one.)
    $values = @()
    if ($null -ne $state.Values) { $values = @($state.Values) }
    $ordered = @($values)
    [Array]::Reverse($ordered)
    foreach ($entry in $ordered) {
        try {
            if ($entry.Existed) {
                $value = ConvertFrom-StoredValue -Kind ([string]$entry.Kind) -Value $entry.Value
                Set-RegValue -Key $entry.Key -Name $entry.Name -Kind ([string]$entry.Kind) -Value $value
                $result.RestoredValues++
            } else {
                Remove-RegValue -Key $entry.Key -Name $entry.Name
                $result.RemovedValues++
            }
        } catch {
            Write-Log (T 'Log.ValueRestoreFailed' -Value @($entry.Key, $entry.Name, $_.Exception.Message)) -Level Warn
            $result.Errors += $entry.Key
        }
    }
    if ($values.Count -gt 0) {
        Write-Log (T 'Log.RegistryRestored' -Value @($result.RestoredValues, $result.RemovedValues)) -Level Ok
    }

    # 5. keys we created
    $keys = @()
    if ($null -ne $state.Keys) { $keys = @($state.Keys) }
    foreach ($k in $keys) {
        try { & $script:Registry.RemoveKey $k.Key } catch { }
    }

    # 6. wallpaper
    if ($null -ne $state.Wallpaper) {
        $result.Wallpaper = Restore-Wallpaper -Wallpaper $state.Wallpaper
    }

    Clear-State
    Write-Log (T 'Log.RestoreComplete') -Level Ok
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

function Show-Gui {
    <#
        WinForms is loaded here, not at the top of the file, so -Version and
        -Restore work on machines without the desktop assemblies.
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

    [System.Windows.Forms.Application]::EnableVisualStyles()

    $W = 620
    $bg      = [System.Drawing.Color]::FromArgb(28, 28, 30)
    $panel   = [System.Drawing.Color]::FromArgb(38, 38, 41)
    $stroke  = [System.Drawing.Color]::FromArgb(58, 58, 62)
    $fg      = [System.Drawing.Color]::FromArgb(240, 240, 245)
    $muted   = [System.Drawing.Color]::FromArgb(155, 155, 165)
    $accent  = [System.Drawing.Color]::FromArgb(10, 132, 255)
    $green   = [System.Drawing.Color]::FromArgb(39, 201, 63)
    $amber   = [System.Drawing.Color]::FromArgb(255, 189, 46)
    $red     = [System.Drawing.Color]::FromArgb(255, 95, 86)

    $fontUi    = New-Object System.Drawing.Font('Segoe UI', 9.5)
    $fontBig   = New-Object System.Drawing.Font('Segoe UI Semibold', 15)
    $fontSmall = New-Object System.Drawing.Font('Segoe UI', 8.5)
    $fontTitle = New-Object System.Drawing.Font('Segoe UI Semibold', 10)
    $fontMono  = New-Object System.Drawing.Font('Consolas', 8.5)

    $form = New-Object System.Windows.Forms.Form
    $form.Text = "$script:AppName v$script:AppVersion"
    $form.ClientSize = New-Object System.Drawing.Size($W, 884)
    $form.StartPosition = 'CenterScreen'
    $form.BackColor = $bg
    $form.ForeColor = $fg
    $form.Font = $fontUi
    $form.FormBorderStyle = 'FixedSingle'
    $form.MaximizeBox = $false
    $form.AutoScaleMode = 'None'

    # ---- header ----------------------------------------------------------
    $header = New-Object System.Windows.Forms.Panel
    $header.Location = New-Object System.Drawing.Point(0, 0)
    $header.Size = New-Object System.Drawing.Size($W, 96)
    $header.BackColor = $panel
    $form.Controls.Add($header)

    $trafficColors = @($red, $amber, $green)
    for ($i = 0; $i -lt 3; $i++) {
        $dot = New-Object System.Windows.Forms.Panel
        $dot.Location = New-Object System.Drawing.Point((20 + 20 * $i), 18)
        $dot.Size = New-Object System.Drawing.Size(12, 12)
        $dot.BackColor = $trafficColors[$i]
        $header.Controls.Add($dot)
    }

    $lblTitle = New-Object System.Windows.Forms.Label
    $lblTitle.Text = $script:AppName
    $lblTitle.Font = $fontBig
    $lblTitle.ForeColor = $fg
    $lblTitle.AutoSize = $true
    $lblTitle.Location = New-Object System.Drawing.Point(18, 38)
    $header.Controls.Add($lblTitle)

    $lblSub = New-Object System.Windows.Forms.Label
    $lblSub.Text = (T 'Ui.Subtitle')
    $lblSub.Font = $fontSmall
    $lblSub.ForeColor = $muted
    $lblSub.AutoSize = $true
    $lblSub.Location = New-Object System.Drawing.Point(21, 68)
    $header.Controls.Add($lblSub)

    $linkVersion = New-Object System.Windows.Forms.LinkLabel
    $linkVersion.Text = "v$script:AppVersion"
    $linkVersion.Font = $fontSmall
    $linkVersion.AutoSize = $true
    $linkVersion.LinkColor = $accent
    $linkVersion.ActiveLinkColor = $accent
    $linkVersion.LinkBehavior = 'HoverUnderline'
    $linkVersion.Location = New-Object System.Drawing.Point(554, 66)
    $linkVersion.Add_LinkClicked({ try { $null = & $script:System.OpenUrl $script:ProjectUrl } catch { } })
    $header.Controls.Add($linkVersion)

    # Language switch: re-labels the live window without a restart.
    $linkLang = New-Object System.Windows.Forms.LinkLabel
    $linkLang.Text = ('{0} >' -f (Get-LangLabel $script:LangCode))
    $linkLang.Font = $fontSmall
    $linkLang.AutoSize = $true
    $linkLang.LinkColor = $muted
    $linkLang.ActiveLinkColor = $accent
    $linkLang.LinkBehavior = 'HoverUnderline'
    $linkLang.Location = New-Object System.Drawing.Point(498, 66)
    $linkLang.Add_LinkClicked({
        $next = Get-NextLangCode -Code $script:LangCode
        $null = Import-Language -Code $next
        $linkLang.Text = ('{0} >' -f (Get-LangLabel $script:LangCode))
        $lblSub.Text = (T 'Ui.Subtitle')
        $lblChoose.Text = (T 'Ui.ChooseModules')
        $cbShortcut.Text = (T 'Ui.AddShortcut')
        $btnApply.Text = (T 'Ui.Apply')
        $btnRestore.Text = (T 'Ui.Restore')
        $status.Text = ''
        if ($null -ne $script:OnRelabel) { & $script:OnRelabel }
    })
    $header.Controls.Add($linkLang)

    # ---- module list -----------------------------------------------------
    $lblChoose = New-Object System.Windows.Forms.Label
    $lblChoose.Text = (T 'Ui.ChooseModules')
    $lblChoose.Font = New-Object System.Drawing.Font('Segoe UI', 8)
    $lblChoose.ForeColor = $muted
    $lblChoose.AutoSize = $true
    $lblChoose.Location = New-Object System.Drawing.Point(22, 112)
    $form.Controls.Add($lblChoose)

    $checks = New-Object System.Collections.ArrayList
    $script:ModuleRows = New-Object System.Collections.ArrayList
    $y = 134
    foreach ($m in (Get-Modules)) {
        $row = New-Object System.Windows.Forms.Panel
        $row.Location = New-Object System.Drawing.Point(12, $y)
        $row.Size = New-Object System.Drawing.Size(($W - 24), 58)
        $row.BackColor = $panel

        $cb = New-Object System.Windows.Forms.CheckBox
        $cb.Text = $m.Title
        $cb.Checked = [bool]$m.Default
        $cb.Font = $fontUi
        $cb.ForeColor = $fg
        $cb.AutoSize = $true
        $cb.Location = New-Object System.Drawing.Point(12, 8)
        $row.Controls.Add($cb)

        $lbl = New-Object System.Windows.Forms.Label
        $lbl.Text = $m.Detail
        $lbl.Font = $fontSmall
        $lbl.ForeColor = $muted
        $lbl.AutoSize = $true
        $lbl.Location = New-Object System.Drawing.Point(32, 32)
        $row.Controls.Add($lbl)

        $form.Controls.Add($row)
        [void]$checks.Add(@{ Id = $m.Id; Control = $cb })
        [void]$script:ModuleRows.Add(@{ Id = $m.Id; Check = $cb; Detail = $lbl })
        $y += 62
    }

    $cbShortcut = New-Object System.Windows.Forms.CheckBox
    $cbShortcut.Text = (T 'Ui.AddShortcut')
    $cbShortcut.Font = $fontSmall
    $cbShortcut.ForeColor = $muted
    $cbShortcut.AutoSize = $true
    $cbShortcut.Location = New-Object System.Drawing.Point(34, ($y + 2))
    $form.Controls.Add($cbShortcut)
    $y += 28

    # ---- log -------------------------------------------------------------
    $logBox = New-Object System.Windows.Forms.RichTextBox
    $logBox.Location = New-Object System.Drawing.Point(20, ($y + 6))
    $logBox.Size = New-Object System.Drawing.Size(($W - 40), 132)
    $logBox.BackColor = [System.Drawing.Color]::FromArgb(21, 21, 23)
    $logBox.ForeColor = $muted
    $logBox.BorderStyle = 'FixedSingle'
    $logBox.Font = $fontMono
    $logBox.ReadOnly = $true
    $logBox.ScrollBars = 'Vertical'
    $logBox.DetectUrls = $false
    $form.Controls.Add($logBox)
    $y += 146

    # Script scope, not a closure: the handler runs while this function is on
    # the stack, but keeping the box here makes that dependency explicit.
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

    # Re-apply the module titles after a language switch.
    $script:OnRelabel = {
        $modules = @{}
        foreach ($m in (Get-Modules)) { $modules[$m.Id] = $m }
        foreach ($entry in $script:ModuleRows) {
            if (-not $modules.ContainsKey($entry.Id)) { continue }
            $entry.Check.Text = $modules[$entry.Id].Title
            $entry.Detail.Text = $modules[$entry.Id].Detail
        }
    }

    # ---- footer ----------------------------------------------------------
    $status = New-Object System.Windows.Forms.Label
    $status.Text = ''
    $status.Font = $fontSmall
    $status.ForeColor = $muted
    $status.AutoSize = $true
    $status.Location = New-Object System.Drawing.Point(22, ($y + 4))
    $form.Controls.Add($status)

    $btnApply = New-Object System.Windows.Forms.Button
    $btnApply.Text = (T 'Ui.Apply')
    $btnApply.Size = New-Object System.Drawing.Size(150, 38)
    $btnApply.Location = New-Object System.Drawing.Point((($W - 150) / 2), ($y + 26))
    $btnApply.FlatStyle = 'Flat'
    $btnApply.BackColor = $accent
    $btnApply.ForeColor = [System.Drawing.Color]::White
    $btnApply.FlatAppearance.BorderSize = 0
    $btnApply.Font = $fontTitle
    $btnApply.Cursor = 'Hand'
    $form.Controls.Add($btnApply)

    $btnRestore = New-Object System.Windows.Forms.Button
    $btnRestore.Text = (T 'Ui.Restore')
    $btnRestore.Size = New-Object System.Drawing.Size(140, 38)
    $btnRestore.Location = New-Object System.Drawing.Point(($W - 150 - 12 - 140), ($y + 26))
    $btnRestore.FlatStyle = 'Flat'
    $btnRestore.BackColor = $panel
    $btnRestore.ForeColor = $fg
    $btnRestore.FlatAppearance.BorderColor = $stroke
    $btnRestore.Cursor = 'Hand'
    $form.Controls.Add($btnRestore)

    $btnApply.Add_Click({
        $selected = @()
        foreach ($c in $checks) { if ($c.Control.Checked) { $selected += $c.Id } }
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
            $r = Invoke-Apply -ModuleIds $selected -CreateDesktopShortcut $cbShortcut.Checked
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
            $null = Invoke-Restore
            $status.ForeColor = $green
            $status.Text = (T 'Ui.Restored')
        } catch {
            $status.ForeColor = $red
            $status.Text = (T 'Ui.RestoreFailed')
            Write-Log $_.Exception.Message -Level Error
        } finally {
            $btnApply.Enabled = $true
            $btnRestore.Enabled = $true
        }
    })

    # Update check off the startup path so the window never waits on GitHub.
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 900
    $timer.Add_Tick({
        $timer.Stop()
        $u = Get-UpdateStatus
        if ($u.Status -eq 'update') {
            $linkVersion.Text = "v$script:AppVersion -> $($u.Latest)"
            $linkVersion.LinkColor = $amber
            $linkVersion.Add_LinkClicked({ try { $null = & $script:System.OpenUrl $u.Url } catch { } })
        }
        Write-Log $u.Message -Level Info
    })
    $form.Add_Shown({ $timer.Start() })
    $form.Add_FormClosed({
        $script:OnLog = $null
        $script:LogBox = $null
    })

    Write-Log (T 'Ui.Ready' -Value @($script:AppName, $script:AppVersion)) -Level Info
    [void]$form.ShowDialog()
    $form.Dispose()
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

function Show-Version {
    Write-Host ''
    Write-Host ("  " + (T 'Cli.VersionLine' -Value @($script:AppName, $script:AppVersion))) -ForegroundColor Cyan
    Write-Host ("  " + (T 'Cli.Project' -Value $script:ProjectUrl)) -ForegroundColor Gray
    Write-Host ("  " + (T 'Cli.License')) -ForegroundColor Gray
    Write-Host ''
}

function Invoke-Elevation {
    <# Re-launch this script elevated, forwarding the switches we were given. #>
    param([string[]]$Arguments)

    $exe = (Get-Process -Id $PID).Path
    if (-not $exe) { $exe = 'powershell.exe' }
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"") + $Arguments
    try {
        Start-Process -FilePath $exe -Verb RunAs -ArgumentList $argList | Out-Null
        return $true
    } catch {
        Write-Host ("  " + (T 'Cli.ElevationCancelled' -Value $_.Exception.Message)) -ForegroundColor Yellow
        return $false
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

    Write-Host ''
    Write-Host ('  ' + (T 'Cli.VersionLine' -Value @($script:AppName, "v$script:AppVersion"))) -ForegroundColor Cyan
    Write-Host ('  ' + (T 'Cli.Project' -Value $script:ProjectUrl)) -ForegroundColor DarkGray
    Write-Host ''

    if (-not (Test-Admin) -and -not $NoElevate) {
        $forward = @()
        if ($Apply)          { $forward += '-Apply' }
        if ($Restore)        { $forward += '-Restore' }
        if ($Only)           { $forward += '-Only'; $forward += $Only }
        if ($NoRestorePoint) { $forward += '-NoRestorePoint' }
        if ($NoExplorerRestart) { $forward += '-NoExplorerRestart' }
        if ($KeepOpen)       { $forward += '-KeepOpen' }

        Write-Host ('  ' + (T 'Cli.NeedAdmin')) -ForegroundColor Yellow
        if (Invoke-Elevation -Arguments $forward) { return 0 }
        Write-Host ('  ' + (T 'Cli.ElevationRefused')) -ForegroundColor Red
        return 1
    }

    if ($Restore) {
        $null = Invoke-Restore
        return 0
    }
    if ($Apply) {
        $ids = Resolve-ModuleIds -List $Only
        $result = Invoke-Apply -ModuleIds $ids -SkipRestorePoint:$NoRestorePoint -SkipExplorerRestart:$NoExplorerRestart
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
