[CmdletBinding()]
param(
    [Parameter(Mandatory, ParameterSetName='Tools')][switch]$CheckTools,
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
if (!$IsWindows -or !$env:CAMP_SIGN_ROOT -or $env:CAMP_SIGN_PIPE -notmatch '^camp-sign-[0-9a-f]{32}$') {
    throw 'Missing batch signing coordinator'
}
$Path = [IO.Path]::GetFullPath($Path)
$name = [IO.Path]::GetFileName($Path)
if ($name -eq 'rockfox-camp.exe') {
    Confirm-Signature $Path
    return
}
if ($name -in 'NSISdl.dll','StartMenu.dll','System.dll','nsDialogs.dll','nsis_tauri_utils.dll','WebView2Loader.dll') {
    Write-Host "Preserving vendor plugin $name"
    return
}
$relative = [IO.Path]::GetRelativePath($env:CAMP_SIGN_ROOT, $Path)
if ($relative -notmatch '^nst[0-9a-f]+\.tmp$' -and $Path -ne $env:CAMP_SIGN_SETUP) {
    throw "Unexpected signing target: $name"
}
# Only a basename crosses the runner-local pipe. The coordinator independently selects the next path.
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $env:CAMP_SIGN_PIPE, [IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(15000)
    $bytes = [Text.Encoding]::UTF8.GetBytes("$name`n")
    $pipe.Write($bytes, 0, $bytes.Length)
    $reader = [IO.StreamReader]::new($pipe)
    if ($reader.ReadLine() -cne 'verified') { throw 'Windows signing coordinator refused the bundle' }
} finally { $pipe.Dispose() }
