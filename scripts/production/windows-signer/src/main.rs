use ssign_core::{authenticode, session::CloudSession, timestamp};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, &'static str>;

fn line(input: &mut impl BufRead) -> Result<Zeroizing<String>> {
    let mut value = Zeroizing::new(String::new());
    input.read_line(&mut value).map_err(|_| "input failed")?;
    if value.pop() != Some('\n') || value.is_empty() || value.contains(['\r', '\0']) {
        return Err("invalid input");
    }
    Ok(value)
}

fn sign(session: &CloudSession, file: &Path) -> Result<()> {
    let pe = fs::read(file).map_err(|_| "cannot read signing input")?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "invalid clock")?;
    let time = authenticode::utc_time(now.as_secs());
    let prepared = authenticode::prepare(&pe, None, None, &time).map_err(|_| "invalid PE")?;
    let signature = session
        .sign_sha256(&prepared.to_be_signed)
        .map_err(|_| "Certum signing failed")?;
    let stamp = timestamp::fetch("http://time.certum.pl/", &signature)
        .map_err(|_| "RFC 3161 timestamp failed")?;
    let signed = authenticode::finalize(
        prepared,
        &signature,
        session.certificate_der(),
        Some(&stamp),
    )
    .map_err(|_| "Authenticode assembly failed")?;
    // NSIS may keep the file open. Only write the private staging copy, never a published file.
    if fs::read(file).map_err(|_| "cannot recheck signing input")? != pe {
        return Err("signing input changed");
    }
    OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(file)
        .and_then(|mut output| {
            output.write_all(&signed)?;
            output.sync_all()
        })
        .map_err(|_| "cannot write signed PE")
}

fn run() -> Result<()> {
    let root = fs::canonicalize(env::var_os("CAMP_SIGN_ROOT").ok_or("missing staging root")?)
        .map_err(|_| "invalid staging root")?;
    let expected = env::var("CAMP_WINDOWS_CERT_SHA256").map_err(|_| "missing certificate pin")?;
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid certificate pin");
    }
    let mut input = io::stdin().lock();
    let session = {
        let email = line(&mut input)?;
        let code = line(&mut input)?;
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid approval");
        }
        // Open once, never load or save a session cache. No provider response reaches the job log.
        CloudSession::open(&email, &code).map_err(|_| "SimplySign authorization failed")?
    };
    let actual = hex::encode(authenticode::sha256(session.certificate_der()));
    if !actual.eq_ignore_ascii_case(&expected) {
        return Err("unexpected signing certificate");
    }
    println!("ready");
    io::stdout()
        .flush()
        .map_err(|_| "cannot signal readiness")?;
    // The coordinator supplies the two verified apps, then the uninstaller and setup for each.
    for stage in ["app", "app", "uninstaller", "setup", "uninstaller", "setup"] {
        let path = line(&mut input)?;
        let file = fs::canonicalize(path.as_str()).map_err(|_| "missing signing input")?;
        let name = file
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("invalid filename")?;
        let allowed = match stage {
            "app" => name == "rockfox-camp.exe",
            "uninstaller" => name.starts_with("nst") && name.ends_with(".tmp"),
            "setup" => name.starts_with("Rockfox Camp_") && name.ends_with("-setup.exe"),
            _ => false,
        };
        if !allowed || !file.starts_with(&root) || !file.is_file() {
            return Err("unexpected signing target");
        }
        sign(&session, &file)?;
        println!("signed");
        io::stdout()
            .flush()
            .map_err(|_| "cannot confirm signature")?;
    }
    Ok(())
}

fn main() {
    if let Err(reason) = run() {
        println!("error: {reason}");
        std::process::exit(1);
    }
}
