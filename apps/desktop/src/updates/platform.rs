use super::{Problem, Result};
use std::{path::Path, process::Output, time::Duration};
use tokio::process::Command;

async fn check(command: &mut Command) -> Result<Output> {
    let output = tokio::time::timeout(Duration::from_secs(45), command.kill_on_drop(true).output())
        .await
        .map_err(|_| Problem::Platform)?
        .map_err(|_| Problem::Platform)?;
    if !output.status.success() {
        return Err(Problem::Platform);
    }
    Ok(output)
}

#[cfg(windows)]
pub async fn verify(directory: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut file = tempfile::Builder::new()
        .suffix(".exe")
        .tempfile_in(directory)?;
    file.write_all(bytes)?;
    let path = file.into_temp_path();
    let current = std::env::current_exe()?;
    let shell = std::env::var_os("SystemRoot").ok_or(Problem::Platform)?;
    let shell = Path::new(&shell).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    // Use Windows' trust policy and the installed app's signer, not a publisher name from the network.
    check(
        Command::new(shell)
            .creation_flags(0x08000000)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"
            $ErrorActionPreference = 'Stop'
            $env:PSModulePath = "$PSHOME\Modules"
            $current = Get-AuthenticodeSignature -LiteralPath $env:CAMP_CURRENT_EXE
            $next = Get-AuthenticodeSignature -LiteralPath $env:CAMP_SETUP_EXE
            if ($current.Status -ne 'Valid' -or $next.Status -ne 'Valid' -or
                !$current.TimeStamperCertificate -or !$next.TimeStamperCertificate -or
                [Convert]::ToBase64String($current.SignerCertificate.RawData) -cne
                [Convert]::ToBase64String($next.SignerCertificate.RawData)) { exit 1 }
        "#,
            ])
            .env("CAMP_CURRENT_EXE", current)
            .env("CAMP_SETUP_EXE", path.as_os_str()),
    )
    .await?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub async fn verify(directory: &Path, bytes: &[u8]) -> Result<()> {
    verify_mac_at(&std::env::current_exe()?, directory, bytes).await
}

#[cfg(target_os = "macos")]
pub(super) async fn verify_mac_at(exe: &Path, directory: &Path, bytes: &[u8]) -> Result<()> {
    let bundle = exe.ancestors().nth(3).ok_or(Problem::Platform)?;
    let parent = bundle.parent().ok_or(Problem::Platform)?;
    if !exe.ends_with("Rockfox Camp.app/Contents/MacOS/rockfox-camp")
        || bundle.canonicalize()? != bundle
        || bundle
            .components()
            .any(|part| part.as_os_str() == "AppTranslocation")
    {
        return Err(Problem::Platform);
    }
    for dir in [parent, bundle] {
        check(Command::new("/bin/test").arg("-w").arg(dir)).await?;
    }
    let info = check(
        Command::new("/usr/bin/codesign")
            .args(["-d", "--verbose=4"])
            .arg(bundle),
    )
    .await?;
    let detail = String::from_utf8_lossy(&info.stderr);
    let team = detail
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|v| {
            v.len() == 10
                && v.bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        })
        .ok_or(Problem::Platform)?;
    let requirement = format!(
        r#"=anchor apple generic and identifier "com.rockfox.camp" and certificate leaf[subject.OU] = "{team}""#
    );
    let scratch = tempfile::tempdir_in(directory)?;
    let next = scratch.path().join("Rockfox Camp.app");
    unpack_mac(scratch.path(), bytes)?;
    for app in [bundle, next.as_path()] {
        check(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--strict", "-R", &requirement])
                .arg(app),
        )
        .await?;
    }
    check(
        Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(next),
    )
    .await?;
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn unpack_mac(directory: &Path, bytes: &[u8]) -> Result<()> {
    use std::{io::Read, path::Component};
    let mut archive =
        tar::Archive::new(flate2::read::GzDecoder::new(bytes).take(1024 * 1024 * 1024));
    let mut remaining = 768 * 1024 * 1024u64;
    for (index, entry) in archive.entries()?.enumerate() {
        let mut entry = entry?;
        remaining = remaining
            .checked_sub(entry.size())
            .ok_or(Problem::Invalid)?;
        let path = entry.path()?;
        let kind = entry.header().entry_type();
        if index >= 8192
            || !path.starts_with("Rockfox Camp.app")
            || !path.components().all(|c| matches!(c, Component::Normal(_)))
            || !(kind.is_file() || kind.is_dir())
            || !entry.unpack_in(directory)?
        {
            return Err(Problem::Invalid);
        }
    }
    let contents = directory.join("Rockfox Camp.app/Contents");
    if !contents.join("MacOS/rockfox-camp").is_file()
        || !contents.join("Resources/runtime/package.json").is_file()
    {
        return Err(Problem::Invalid);
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub async fn verify(_: &Path, _: &[u8]) -> Result<()> {
    Err(Problem::Incompatible)
}
