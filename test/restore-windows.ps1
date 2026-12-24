param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
# Windows PowerShell adds machine-wide modules if PSHOME is supplied at startup. Enable only the inbox modules here.
$env:PSModulePath = "$PSHOME\Modules"
$destination = Join-Path $Root 'empty workstation'
. (Join-Path $PSScriptRoot '..\scripts\production\restore-windows.ps1') -Directory $destination

# No installers, accounts, repositories or registry writes outside the fixture.
$available = @{ 'tar.exe' = $true }
$installed = @()
$events = @()
$signedIn = $false
$dirty = $false
function Update-ToolPath {}
function Get-Command([string]$Name) { $available[$Name] }
function Install-ReleaseTool([string]$Id) {
    $script:installed += $Id
    $tools = @{
        'Git.Git' = 'git.exe','env.exe'; 'GitHub.cli' = 'gh.exe'; 'Microsoft.PowerShell' = 'pwsh.exe'
        'OpenJS.NodeJS.24' = 'node.exe','npm.cmd'; 'Rustlang.Rustup' = 'rustup.exe','cargo.exe'
        'infisical.infisical' = 'infisical.exe'; 'Microsoft.WindowsSDK.10.0.26100' = 'signtool.exe'
        'Certum.SmartSignSimplySignDesktop' = (Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe')
    }
    foreach ($tool in $tools[$Id]) { $available[$tool] = $true }
}
function Invoke-ReleaseTool([string]$Tool) {
    $command = "$Tool $args"
    $script:events += $command
    switch -Wildcard ($command) {
        'node.exe -p *' { '24.0.0' }
        'gh attestation verify *' { '--source-ref --source-digest --signer-workflow --deny-self-hosted-runners' }
        'gh auth status *' {
            if ($signedIn) { '{"hosts":{"github.com":[{"state":"success","tokenSource":"keyring"}]}}' }
            else { '{"hosts":{"github.com":[]}}' }
        }
        'gh auth login *--web' { $script:signedIn = $true }
        'gh api user --jq .login' { 'Yanhu007' }
        'gh api user --jq .id' { '123' }
        'gh api */branches/main --jq .commit.sha' { 'a' * 40 }
        'git clone *' {
            [void](New-Item -ItemType Directory -Path (Join-Path $destination '.git') -Force)
            Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\rust-toolchain.toml') -Destination $destination
        }
        'git remote get-url *' { 'https://github.com/Yanhu007/rockfox-camp.git' }
        'git branch --show-current' { 'main' }
        'git status --porcelain' { if ($dirty) { ' M package.json' } }
        'git rev-parse HEAD' { 'a' * 40 }
        'git config --local *' {}
        'git fetch --no-tags origin main' {}
        'git merge --ff-only FETCH_HEAD' {}
        'rustup.exe toolchain install *' { $script:rustVersion = $args[2] }
        'rustup.exe show active-toolchain' { "$rustVersion-x86_64-pc-windows-msvc (test fixture)" }
        'npm.cmd ci --ignore-scripts *' {}
        'node.exe *tauri.js --version' {}
        default { throw "Unexpected operation: $command" }
    }
}
function node.exe {
    if ("$args" -ne '.\scripts\production\local.mjs --restore') { throw 'Unexpected release invocation' }
    $script:events += 'restore'
    $global:LASTEXITCODE = 2
}
Restore-Camp
if (!$signedIn -or $installed.Count -ne 8 -or $events[-1] -ne 'restore' -or $restoreExitCode -ne 2) {
    throw 'Incomplete first recovery or publication blocker concealed'
}
$events = @()
Restore-Camp
if ($installed.Count -ne 8 -or $events -like 'gh auth login *' -or $events -notcontains 'git merge --ff-only FETCH_HEAD') {
    throw 'Repeat recovery should reuse existing tools, login and checkout'
}
$dirty = $true
$events = @()
try { Restore-Camp; throw 'Dirty checkout accepted' }
catch { if ($_.Exception.Message -notlike 'Use a clean main*') { throw } }
if ($events -like 'git fetch *' -or $events -contains 'restore') { throw 'Dirty checkout was modified' }
