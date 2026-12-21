param([string]$NodePath = "$env:ProgramFiles\nodejs\node.exe", [switch]$Supervise)
$ErrorActionPreference = 'Stop'
if (!$Supervise) { throw 'Start the gateway with start-gateway-hidden.vbs.' }
$env:COPILOT_PROXY_HOME = $PSScriptRoot
$env:GH_TOKEN = $null
$env:GITHUB_TOKEN = $null

$cli = Join-Path $PSScriptRoot 'app\node_modules\rockfox-camp\cli.mjs'
$stdout = Join-Path $PSScriptRoot 'service.stdout.log'
$stderr = Join-Path $PSScriptRoot 'service.stderr.log'
$info = [Diagnostics.ProcessStartInfo]::new($NodePath, "`"$cli`" serve --port 18189")
$info.WorkingDirectory = $PSScriptRoot
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
function Invoke-Gateway {
    $outLog = [IO.File]::Open($stdout, 'Append', 'Write', 'Read')
    try {
        $errLog = [IO.File]::Open($stderr, 'Append', 'Write', 'Read')
        try {
            $child = [Diagnostics.Process]::Start($info)
            try {
                $outCopy = $child.StandardOutput.BaseStream.CopyToAsync($outLog)
                $errCopy = $child.StandardError.BaseStream.CopyToAsync($errLog)
                $child.WaitForExit()
                [void]$outCopy.GetAwaiter().GetResult()
                [void]$errCopy.GetAwaiter().GetResult()
                return $child.ExitCode
            } finally { $child.Dispose() }
        } finally { $errLog.Dispose() }
    } finally { $outLog.Dispose() }
}

$lockPath = Join-Path $PSScriptRoot 'service.lock'
try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'Write', 'Read') }
catch [IO.IOException] {
    if (($_.Exception.HResult -band 0xffff) -eq 32) { exit 0 }
    throw
}
try {
    $lock.SetLength(0)
    $bytes = [Text.Encoding]::ASCII.GetBytes("$PID")
    $lock.Write($bytes, 0, $bytes.Length)
    $lock.Flush()
    $failures = 0
    while ($true) {
        foreach ($path in @($stdout, $stderr)) {
            if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 5MB) {
                Move-Item -LiteralPath $path -Destination "$path.1" -Force
            }
        }
        $elapsed = [Diagnostics.Stopwatch]::StartNew()
        $code = Invoke-Gateway
        if ($code -eq 0) { exit 0 }
        if ($elapsed.Elapsed.TotalMinutes -ge 10) { $failures = 0 }
        $failures++
        Add-Content -LiteralPath $stderr -Encoding UTF8 -Value ('{0:o} gateway exit 0x{1:X8}, failure {2}' -f (Get-Date), $code, $failures)
        if ($failures -gt 3) { exit 1 }
        Start-Sleep -Seconds (5 * $failures)
    }
} finally { $lock.Dispose() }
