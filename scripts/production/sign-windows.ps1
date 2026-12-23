[CmdletBinding()]
param(
    [Parameter(Mandatory, ParameterSetName='Tools')][switch]$CheckTools,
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
if ($CheckTools) { return }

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
if ($env:CI -or -not $IsWindows -or -not $env:CAMP_SIGN_ROOT -or -not $env:CERTUM_EMAIL) {
    throw 'Signing requires the local Camp release assistant'
}
$x64 = 'windows-x64\project\apps\desktop\target\x86_64-pc-windows-msvc\release'
$arm64 = 'windows-arm64\project\apps\desktop\target\aarch64-pc-windows-msvc\release'
if ($Path) {
    $Path = [IO.Path]::GetFullPath($Path)
    $relative = [IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $Path)
    $name = [IO.Path]::GetFileName($Path)
    if ($name -eq 'rockfox-camp.exe') {
        Confirm-Signature $Path
        return
    }
    # Tauri also offers the NSIS toolchain's DLLs to the hook. Do not sign vendor files as Camp.
    if ($name -in 'NSISdl.dll','StartMenu.dll','System.dll','nsDialogs.dll','nsis_tauri_utils.dll','WebView2Loader.dll') {
        Write-Host "Preserving vendor plugin $name"
        return
    }
    # makensis passes a temporary uninstaller to !uninstfinalize before producing the setup EXE.
    $setup = [IO.Path]::GetDirectoryName($relative) -in "$x64\bundle\nsis","$arm64\bundle\nsis"
    if ($relative -notmatch '^nst[0-9a-f]+\.tmp$' -and
        -not ($setup -and $name -match '^Rockfox Camp_\d+\.\d+\.\d+_(x64|arm64)-setup\.exe$')) {
        throw "Unexpected signing target: $name"
    }
    $files = @($Path)
} else {
    if ([IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $FirstApp) -ne "$x64\rockfox-camp.exe" -or
        [IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $SecondApp) -ne "$arm64\rockfox-camp.exe") {
        throw 'Expected the two native Camp executables for this batch'
    }
    $files = @($FirstApp, $SecondApp)
}

$tool = Join-Path $env:CAMP_SIGN_ROOT 'ssign.exe'
if ((Get-FileHash -LiteralPath $tool).Hash -ne '31D47F1034646CA62491BB5523F612BB98E3B35446D244E710B79C450B47F9F7') {
    throw 'Unexpected ssign executable'
}
$start = [Diagnostics.ProcessStartInfo]::new($tool)
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.Environment.Clear()
$start.Environment['SystemRoot'] = $env:SystemRoot
$start.Environment['CERTUM_EMAIL'] = $env:CERTUM_EMAIL
foreach ($key in 'USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_CACHE_HOME','TEMP','TMP') {
    $start.Environment[$key] = $env:CAMP_SIGN_ROOT
}
foreach ($file in $files) { $start.ArgumentList.Add([IO.Path]::GetFullPath($file)) }
if ($FirstApp) {
    $code = Read-Host 'Rockfox Camp (x64 + ARM64) - SimplySign code' -AsSecureString
    try {
        if (-not $code.Length) { throw 'Signing cancelled' }
        $start.Environment['CERTUM_TOKEN'] = ConvertFrom-SecureString $code -AsPlainText
    } finally { $code.Dispose() }
}
try {
    $process = [Diagnostics.Process]::Start($start)
} finally { $start.Environment.Clear() }
try {
    $process.BeginOutputReadLine()
    $process.BeginErrorReadLine()
    if (-not $process.WaitForExit(180000)) {
        Stop-Process -Id $process.Id
        throw 'SimplySign timed out'
    }
    if ($process.ExitCode -ne 0) { throw 'SimplySign failed; no installer will be published' }
} finally { $process.Dispose() }
foreach ($file in $files) { Confirm-Signature $file }
