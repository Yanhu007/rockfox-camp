[CmdletBinding()]
param(
    [Parameter(Mandatory, ParameterSetName='Tools')][switch]$CheckTools,
    [Parameter(Mandatory, ParameterSetName='Connect')][switch]$Connect,
    [Parameter(Mandatory, ParameterSetName='Batch')][string]$FirstApp,
    [Parameter(Mandatory, ParameterSetName='Batch')][string]$SecondApp,
    [Parameter(Mandatory, ParameterSetName='Bundle')][string]$Path,
    [Parameter(Mandatory, ParameterSetName='Verify')][string]$Verify
)

$ErrorActionPreference = 'Stop'
$fingerprint = $env:CAMP_WINDOWS_CERT_SHA256
if ($fingerprint -notmatch '^[0-9a-f]{64}$') { throw 'Expected the certificate SHA-256 fingerprint' }
$sdk = Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $sdk) {
    $sdk = Get-Item "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
        Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $sdk) { throw 'Install the Windows SDK signing tools' }
$desktop = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe'
if ($CheckTools) {
    if (!(Test-Path -LiteralPath $desktop -PathType Leaf)) { throw 'Install Certum SimplySign Desktop on the signing workstation' }
    return
}

function Confirm-Signature([string]$File) {
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate -or
        $signature.SignerCertificate.GetCertHashString('SHA256') -ne $fingerprint) {
        throw "Missing timestamp or wrong Authenticode identity: $([IO.Path]::GetFileName($File))"
    }
    & $sdk verify /pa /all /tw /q $File
    if ($LASTEXITCODE -ne 0) { throw 'SignTool rejected the signature' }
}

if ($Verify) {
    Confirm-Signature $Verify
    return
}
if ($env:CI -or -not $IsWindows -or -not $env:CAMP_SIGN_ROOT) {
    throw 'Signing requires the local Camp release assistant'
}
if ($Connect) {
    if (!(Get-Process -Name SimplySignDesktop -ErrorAction SilentlyContinue)) {
        Start-Process -FilePath $desktop
    }
    Write-Host 'Connect in SimplySign Desktop from the Windows notification area. Enter the code ONLY in the Certum app.'
    $confirmation = Read-Host 'When connected, press Enter here (no code) to sign both architectures' -AsSecureString
    try {
        if ($confirmation.Length) { throw 'Expected Enter only. Never enter a code in this terminal.' }
    } finally { $confirmation.Dispose() }
    return
}
$x64 = 'windows-x64\project\apps\desktop\target\x86_64-pc-windows-msvc\release'
$arm64 = 'windows-arm64\project\apps\desktop\target\aarch64-pc-windows-msvc\release'
if ($Path) {
    $target = switch ($env:CAMP_SIGN_TARGET) {
        'windows-x64' { $x64 }
        'windows-arm64' { $arm64 }
        default { throw 'Expected the active Camp bundle target' }
    }
    $Path = [IO.Path]::GetFullPath($Path)
    $relative = [IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $Path)
    $name = [IO.Path]::GetFileName($Path)
    if ($relative -eq "$target\rockfox-camp.exe") {
        Confirm-Signature $Path
        return
    }
    # Tauri also offers the NSIS toolchain's DLLs to the hook. Do not sign vendor files as Camp.
    if ($name -in 'NSISdl.dll','StartMenu.dll','System.dll','nsDialogs.dll','nsis_tauri_utils.dll','WebView2Loader.dll') {
        Write-Host "Preserving vendor plugin $name"
        return
    }
    # makensis can continue after a failing !uninstfinalize hook. Require positive verification per target.
    $receipt = Join-Path $env:CAMP_SIGN_ROOT "$env:CAMP_SIGN_TARGET.uninstaller-verified"
    $uninstaller = $relative -match '^nst[0-9a-f]+\.tmp$'
    $arch = $env:CAMP_SIGN_TARGET.Split('-')[-1]
    if (!$uninstaller -and $relative -ne "$target\bundle\nsis\Rockfox Camp_$($env:CAMP_SIGN_VERSION)_$arch-setup.exe") {
        throw "Unexpected signing target: $name"
    }
    if (!$uninstaller -and !(Test-Path -LiteralPath $receipt -PathType Leaf)) {
        throw "Missing verified NSIS uninstaller for $arch"
    }
    $files = @($Path)
} else {
    if ([IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $FirstApp) -ne "$x64\rockfox-camp.exe" -or
        [IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $SecondApp) -ne "$arm64\rockfox-camp.exe") {
        throw 'Expected the two native Camp executables for this batch'
    }
    $files = @($FirstApp, $SecondApp)
}

$now = Get-Date
$matchesCert = @(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
    $_.HasPrivateKey -and $_.NotBefore -le $now -and $_.NotAfter -gt $now -and
        $_.GetCertHashString('SHA256') -eq $fingerprint
})
if ($matchesCert.Count -ne 1) { throw 'Connect SimplySign Desktop with the expected valid signing certificate' }
# /sha1 is the Windows store selector only. Both the file and the timestamp use SHA-256.
& $sdk sign /q /s My /sha1 $matchesCert[0].Thumbprint /fd SHA256 /tr http://time.certum.pl /td SHA256 @files
if ($LASTEXITCODE -ne 0) { throw "SignTool failed (exit $LASTEXITCODE). Check the SimplySign Desktop connection and timestamp service." }
foreach ($file in $files) { Confirm-Signature $file }
if ($Path -and $uninstaller) { New-Item -ItemType File -Path $receipt -ErrorAction Stop | Out-Null }
