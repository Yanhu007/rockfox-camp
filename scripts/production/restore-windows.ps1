#Requires -Version 5.1
param([string]$Directory = (Join-Path $HOME 'rockfox-camp-release'))

# This entry point also runs directly from Downloads, before Git or Node is installed.
function Invoke-ReleaseTool([string]$Tool) {
    if ($Tool -in 'git','gh') {
        env -u GH_TOKEN -u GITHUB_TOKEN $Tool @args
    } else {
        & $Tool @args
    }
    if ($LASTEXITCODE -ne 0) { throw "$Tool $($args[0]) failed (exit $LASTEXITCODE)." }
}

function Update-ToolPath {
    $paths = @(
        $env:Path
        [Environment]::GetEnvironmentVariable('Path', 'Machine')
        [Environment]::GetEnvironmentVariable('Path', 'User')
        "$env:ProgramFiles\Git\usr\bin"
        "$env:USERPROFILE\.cargo\bin"
        "$env:LOCALAPPDATA\Microsoft\WinGet\Links"
    ) -split ';' | Where-Object { $_ } | Select-Object -Unique
    $env:Path = $paths -join ';'
}

function Install-ReleaseTool([string]$Id) {
    $winget = (Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$winget) {
        $package = Get-AppxPackage -Name Microsoft.DesktopAppInstaller
        if ($package) { $winget = Join-Path $package.InstallLocation 'winget.exe' }
    }
    if (!$winget -or !(Test-Path -LiteralPath $winget -PathType Leaf)) {
        throw 'Install Microsoft App Installer from https://apps.microsoft.com/detail/9nblggh4nns1 and run restore again.'
    }
    Write-Host "Installing $Id from WinGet..."
    Invoke-ReleaseTool $winget install --exact --source winget --id $Id --silent @args
    Update-ToolPath
}

function Initialize-ReleaseTools {
    Update-ToolPath
    $tools = [ordered]@{
        'git.exe' = 'Git.Git'
        'gh.exe' = 'GitHub.cli'
        'pwsh.exe' = 'Microsoft.PowerShell'
        'node.exe' = 'OpenJS.NodeJS.24'
        'rustup.exe' = 'Rustlang.Rustup'
    }
    foreach ($tool in $tools.Keys) {
        if (!(Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
            Install-ReleaseTool $tools[$tool]
        }
    }
    if (!(Get-Command infisical.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        Install-ReleaseTool infisical.infisical --version 0.45.21
    }
    if (!(Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue) -and
        !(Test-Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe")) {
        Install-ReleaseTool Microsoft.WindowsSDK.10.0.26100
    }
    $desktop = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe'
    if (!(Get-Command $desktop -CommandType Application -ErrorAction SilentlyContinue)) {
        Install-ReleaseTool Certum.SmartSignSimplySignDesktop --version 9.4.7.95
    }
    foreach ($tool in @($tools.Keys) + @('env.exe','tar.exe','npm.cmd','cargo.exe','infisical.exe',$desktop)) {
        if (!(Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
            throw "Cannot find $tool. Check the installation and re-run in a fresh terminal."
        }
    }
    $node = [version](Invoke-ReleaseTool node.exe -p 'process.versions.node')
    if ($node -lt [version]'22.12.0') { throw 'Node.js 22.12 or newer is required. Install Node.js 24 LTS and retry.' }
    $help = Invoke-ReleaseTool gh attestation verify --help
    foreach ($option in '--source-ref','--source-digest','--signer-workflow','--deny-self-hosted-runners') {
        if (!($help -match $option)) { throw "Update GitHub CLI: missing gh attestation verify $option." }
    }
}

function Initialize-ReleaseCheckout([string]$Destination) {
    $repo = 'Yanhu007/rockfox-camp'
    $origin = "https://github.com/$repo.git"
    $accounts = Invoke-ReleaseTool gh auth status --active --hostname github.com --json hosts | ConvertFrom-Json
    if ($accounts.hosts.'github.com'.state -notcontains 'success') {
        Invoke-ReleaseTool gh auth login --hostname github.com --git-protocol https --web
        $accounts = Invoke-ReleaseTool gh auth status --active --hostname github.com --json hosts | ConvertFrom-Json
    }
    if ($accounts.hosts.'github.com'.tokenSource -notcontains 'keyring') {
        throw 'Sign in to GitHub CLI with Windows Credential Manager available. Do not use plain text token storage.'
    }
    if ((Invoke-ReleaseTool gh api user --jq .login) -cne 'Yanhu007') {
        throw 'Select the Yanhu007 GitHub account and run restore again.'
    }
    $new = !(Test-Path -LiteralPath $Destination)
    if ($new) {
        Invoke-ReleaseTool git clone --branch main --single-branch $origin $Destination
    } elseif (!(Test-Path -LiteralPath (Join-Path $Destination '.git'))) {
        throw 'The destination already exists and is not a checkout. Choose a new -Directory.'
    }
    Set-Location -LiteralPath $Destination
    if ((Invoke-ReleaseTool git remote get-url origin) -cne $origin -or
        (Invoke-ReleaseTool git remote get-url --push origin) -cne $origin -or
        (Invoke-ReleaseTool git branch --show-current) -cne 'main' -or
        (Invoke-ReleaseTool git status --porcelain)) {
        throw 'Use a clean main checkout of https://github.com/Yanhu007/rockfox-camp.git. No files were replaced.'
    }
    if ($new) {
        $id = Invoke-ReleaseTool gh api user --jq .id
        if ($id -notmatch '^\d+$') { throw 'GitHub owner ID not available.' }
        Invoke-ReleaseTool git config --local user.name Yanhu007
        Invoke-ReleaseTool git config --local user.email "$id+Yanhu007@users.noreply.github.com"
        Invoke-ReleaseTool git config --local credential.https://github.com.helper '!env -u GH_TOKEN -u GITHUB_TOKEN gh auth git-credential'
    } else {
        Invoke-ReleaseTool git fetch --no-tags origin main
        Invoke-ReleaseTool git merge --ff-only FETCH_HEAD
    }
    $head = Invoke-ReleaseTool gh api "repos/$repo/branches/main" --jq .commit.sha
    if ($head -notmatch '^[a-f0-9]{40}$' -or (Invoke-ReleaseTool git rev-parse HEAD) -cne $head) {
        throw 'Checkout does not match the current remote main. Resolve local changes before retrying.'
    }
}

function Restore-Camp {
    $ErrorActionPreference = 'Stop'
    if ($env:OS -ne 'Windows_NT' -or $env:CI) { throw 'Use an interactive Windows signing workstation.' }
    foreach ($name in 'GH_TOKEN','GITHUB_TOKEN','GH_HOST','INFISICAL_TOKEN','INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN',
        'NODE_OPTIONS','NODE_PATH','CARGO_TARGET_DIR') {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
    Initialize-ReleaseTools
    Initialize-ReleaseCheckout $Directory
    $toolchain = Select-String -LiteralPath .\rust-toolchain.toml -Pattern '^channel = "(\d+\.\d+\.\d+)"$'
    if (!$toolchain) { throw 'Expected a pinned Rust release.' }
    $version = $toolchain.Matches[0].Groups[1].Value
    Invoke-ReleaseTool rustup.exe toolchain install $version --profile minimal --no-self-update
    if ((Invoke-ReleaseTool rustup.exe show active-toolchain) -notlike "$version-*") {
        throw "Rust override detected. The checkout requires toolchain $version."
    }
    Invoke-ReleaseTool npm.cmd ci --ignore-scripts --no-audit --no-fund
    Invoke-ReleaseTool node.exe .\node_modules\@tauri-apps\cli\tauri.js --version
    & node.exe .\scripts\production\local.mjs --restore
    $result = $LASTEXITCODE
    if ($result -notin 0,2) { throw "Release workstation recovery failed (exit $result)." }
    Write-Host "Release checkout: $PWD"
    $script:restoreExitCode = $result
}

if ($MyInvocation.InvocationName -ne '.') {
    Restore-Camp
    $env:CERTUM_EMAIL = [Environment]::GetEnvironmentVariable('CERTUM_EMAIL', 'User')
    exit $restoreExitCode
}
