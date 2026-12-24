param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$hook = Join-Path $PSScriptRoot '..\scripts\production\sign-windows.ps1'
$env:CAMP_WINDOWS_CERT_SHA256 = 'a' * 64
$env:CAMP_SIGN_VERSION = '1.2.3'
$cert = [pscustomobject]@{
    HasPrivateKey = $true
    NotBefore = (Get-Date).AddDays(-1)
    NotAfter = (Get-Date).AddDays(1)
    Thumbprint = 'b' * 40
}
$cert | Add-Member ScriptMethod GetCertHashString { param($algorithm) if ($algorithm -eq 'SHA256') { 'a' * 64 } }
$calls = @{ prompts = 0; signed = @(); verified = @() }
$timestamp = $true

# All certificate store, UI and SDK operations stay inside this fixture.
function Get-Command([string]$Name) {
    if ($Name -ne 'signtool.exe') { throw 'Unexpected signing tool' }
    [pscustomobject]@{ Source = 'Invoke-TestSdk' }
}
function Get-Process { $true }
function Start-Process { throw 'Unexpected application launch' }
function Read-Host([string]$Prompt, [switch]$AsSecureString) {
    if (!$AsSecureString -or $Prompt -notlike '*press Enter*') { throw 'Unexpected credential prompt' }
    $calls.prompts++
    [Security.SecureString]::new()
}
function Get-ChildItem([string]$Path, [switch]$CodeSigningCert) {
    if ($Path -ne 'Cert:\CurrentUser\My' -or !$CodeSigningCert) { throw 'Unexpected certificate store' }
    $cert
}
function Get-AuthenticodeSignature([string]$LiteralPath) {
    [pscustomobject]@{ Status = 'Valid'; TimeStamperCertificate = $timestamp; SignerCertificate = $cert }
}
function Invoke-TestSdk {
    if ($args[0] -eq 'sign') {
        if (($args[0..11] -join ' ') -ne "sign /q /s My /sha1 $($cert.Thumbprint) /fd SHA256 /tr http://time.certum.pl /td SHA256") {
            throw 'Wrong certificate selection or digest'
        }
        $calls.signed += $args[12..($args.Count - 1)]
    } elseif ($args[0] -eq 'verify') {
        $calls.verified += $args[-1]
    } else { throw 'Unexpected SDK command' }
    $global:LASTEXITCODE = 0
}

$x64 = Join-Path $Root 'windows-x64\project\apps\desktop\target\x86_64-pc-windows-msvc\release'
$arm64 = Join-Path $Root 'windows-arm64\project\apps\desktop\target\aarch64-pc-windows-msvc\release'
& $hook -Connect
& $hook -FirstApp "$x64\rockfox-camp.exe" -SecondApp "$arm64\rockfox-camp.exe"
foreach ($arch in 'x64','arm64') {
    $env:CAMP_SIGN_TARGET = "windows-$arch"
    $out = if ($arch -eq 'x64') { $x64 } else { $arm64 }
    $setup = "$out\bundle\nsis\Rockfox Camp_1.2.3_$arch-setup.exe"
    & $hook -Path "$out\rockfox-camp.exe"
    & $hook -Path "$out\System.dll"
    try { & $hook -Path $setup; throw 'Unsigned uninstaller accepted' }
    catch { if ($_.Exception.Message -notlike 'Missing verified NSIS uninstaller*') { throw } }
    if ($arch -eq 'x64') {
        $timestamp = $false
        try { & $hook -Path "$Root\nst012.tmp"; throw 'Missing timestamp accepted' }
        catch { if ($_.Exception.Message -notlike 'Missing timestamp*identity*') { throw } }
        $timestamp = $true
        try { & $hook -Path $setup; throw 'Failed uninstaller accepted' }
        catch { if ($_.Exception.Message -notlike 'Missing verified NSIS uninstaller*') { throw } }
    }
    & $hook -Path "$Root\nstabc.tmp"
    & $hook -Path $setup
    if ($calls.signed[-1] -ne $setup -or $calls.verified[-1] -ne $setup) { throw 'Setup was not signed and verified' }
}
if ($calls.prompts -ne 1 -or $calls.signed.Count -ne 7 -or $calls.signed -like '*.dll') { throw 'Unexpected signing batch' }
$env:CAMP_WINDOWS_CERT_SHA256 = 'c' * 64
try { & $hook -Path $setup; throw 'Wrong signing identity accepted' }
catch { if ($_.Exception.Message -notlike 'Connect SimplySign Desktop*') { throw } }
