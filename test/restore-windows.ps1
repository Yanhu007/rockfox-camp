param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
# Windows PowerShell adds machine-wide modules if PSHOME is supplied at startup. Enable only the inbox modules here.
$env:PSModulePath = "$PSHOME\Modules"
$destination = Join-Path $Root 'empty workstation'
. (Join-Path $PSScriptRoot '..\scripts\production\restore-windows.ps1') -Directory $destination

# No installers, accounts, repositories or registry writes outside the fixture.
$available = @{}
$installed = @()
$events = @()
$signedIn = $false
$dirty = $false
function Update-ToolPath {}
function Get-Command([string]$Name) { $available[$Name] }
function Install-ReleaseTool([string]$Id) {
    $script:installed += $Id
    $tools = @{
        'Git.Git' = 'git.exe','env.exe'; 'GitHub.cli' = 'gh.exe'; 'OpenJS.NodeJS.24' = 'node.exe','npm.cmd'
    }
    if (!$tools.ContainsKey($Id)) { throw "Unexpected workstation dependency: $Id" }
    foreach ($tool in $tools[$Id]) { $available[$tool] = $true }
}
function Invoke-ReleaseTool([string]$Tool) {
    $command = "$Tool $args"
    $script:events += $command
    switch -Wildcard ($command) {
        'node.exe -p *' { '24.0.0' }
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
        }
        'git remote get-url *' { 'https://github.com/Yanhu007/rockfox-camp.git' }
        'git branch --show-current' { 'main' }
        'git status --porcelain' { if ($dirty) { ' M package.json' } }
        'git rev-parse HEAD' { 'a' * 40 }
        'git config --local *' {}
        'git fetch --no-tags origin main' {}
        'git merge --ff-only FETCH_HEAD' {}
        default { throw "Unexpected operation: $command" }
    }
}
function node.exe {
    if ("$args" -ne '.\scripts\production\local.mjs --restore') { throw 'Unexpected release invocation' }
    $script:events += 'restore'
    $global:LASTEXITCODE = 2
}
Restore-Camp
if (!$signedIn -or $installed.Count -ne 3 -or $events[-1] -ne 'restore' -or $restoreExitCode -ne 2) {
    throw 'Incomplete first recovery or publication blocker concealed'
}
$events = @()
Restore-Camp
if ($installed.Count -ne 3 -or $events -like 'gh auth login *' -or $events -notcontains 'git merge --ff-only FETCH_HEAD') {
    throw 'Repeat recovery should reuse existing tools, login and checkout'
}
$dirty = $true
$events = @()
try { Restore-Camp; throw 'Dirty checkout accepted' }
catch { if ($_.Exception.Message -notlike 'Use a clean main*') { throw } }
if ($events -like 'git fetch *' -or $events -contains 'restore') { throw 'Dirty checkout was modified' }
