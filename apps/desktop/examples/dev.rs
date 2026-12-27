#![cfg_attr(windows, windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    env,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Stdio},
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DevProfile {
    instance_id: String,
    directory: PathBuf,
    set: HashMap<String, String>,
    unset: Vec<String>,
}

fn start_service() -> Result<Child, Box<dyn std::error::Error>> {
    let desktop = Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime = desktop.join("target/debug/runtime");
    let mut child = rockfox_camp::node(&runtime)
        .arg(desktop.join("../../scripts/dev-desktop.mjs"))
        .arg("--serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().ok_or("Missing Dev service pipe")?).read_line(&mut line)?;
    let profile: DevProfile = serde_json::from_str(&line)?;
    env::set_current_dir(profile.directory.parent().ok_or("Invalid Dev home")?)?;
    for name in profile.unset {
        env::remove_var(name);
    }
    for (name, value) in profile.set {
        env::set_var(name, value);
    }
    env::set_var("ROCKFOX_CAMP_HOME", profile.directory);
    env::set_var("CAMP_DEV_INSTANCE", profile.instance_id);
    Ok(child)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // A directly opened Dev window owns the service through its stdin pipe.
    let _service = if env::var_os("CAMP_DEV_INSTANCE").is_none() {
        Some(start_service()?)
    } else {
        None
    };
    let home = PathBuf::from(env::var_os("ROCKFOX_CAMP_HOME").ok_or("Run npm run dev:desktop")?);
    let id = home
        .parent()
        .and_then(|dir| dir.file_name())
        .and_then(|name| name.to_str())
        .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("Invalid development profile")?;
    if !home.is_absolute()
        || !home.ends_with("State")
        || home
            .parent()
            .and_then(|dir| dir.parent())
            .and_then(|dir| dir.file_name())
            != Some("Camp Dev".as_ref())
        || env::var("CAMP_DEV_INSTANCE")?.is_empty()
    {
        return Err("Run npm run dev:desktop".into());
    }
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("com.rockfox.camp.dev.{id}");
    context.config_mut().product_name = Some("Rockfox Camp Dev".into());
    rockfox_camp::build(context, |_, notice| eprintln!("{notice}"))?.run(rockfox_camp::on_event);
    Ok(())
}
