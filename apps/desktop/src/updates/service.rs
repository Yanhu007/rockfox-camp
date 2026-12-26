use super::{
    manifest::Identity,
    storage::{Pending, Restart, Store},
    Problem, Result,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handoff {
    plan_id: String,
    binding: Option<String>,
    unchanged: bool,
    legacy_version: Option<String>,
    transfer_startup: Option<bool>,
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    data: Option<Handoff>,
    code: Option<String>,
}

fn invoke(
    root: &Path,
    action: &str,
    proof: Option<&str>,
) -> std::result::Result<Option<Handoff>, String> {
    let output = crate::node(root)
        .arg(root.join("packages/bootstrap/desktop-update.mjs"))
        .arg(action)
        .args(proof)
        .output()
        .map_err(|_| "RUNTIME_UNAVAILABLE")?;
    let reply: Reply =
        serde_json::from_slice(&output.stdout).map_err(|_| "CONTROL_INVALID_REPLY")?;
    if !output.status.success() || !reply.ok {
        return Err(reply
            .code
            .unwrap_or_else(|| "RUNTIME_RECOVERY_REQUIRED".into()));
    }
    Ok(reply.data)
}

fn plan(root: &Path) -> std::result::Result<Handoff, String> {
    invoke(root, "plan", None)?.ok_or_else(|| "CONTROL_INVALID_REPLY".into())
}

fn problem(code: String) -> Problem {
    match code.as_str() {
        "SERVER_BUSY" | "SERVER_START_TIMEOUT" => Problem::ServiceBusy,
        "SERVER_PORT_IN_USE" | "SERVER_PORT_MISMATCH" => Problem::ServicePort,
        "RUNTIME_ROLLED_BACK" => Problem::ServiceRolledBack,
        "STARTUP_CHANGE_FAILED" | "STARTUP_CHANGED" => Problem::ServiceStartup,
        "SERVER_STOP_TIMEOUT"
        | "SERVER_STOP_UNVERIFIED"
        | "SERVER_START_FAILED"
        | "RUNTIME_RECOVERY_REQUIRED" => Problem::ServiceRecovery,
        _ => Problem::ServiceUnverified,
    }
}

// Called under exclusive access to the bundled runtime. On Windows install may never return.
pub(super) fn install(
    root: &Path,
    store: &mut Store,
    identity: Identity,
    installer: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let handoff = plan(root).map_err(problem)?;
    let restart = handoff
        .binding
        .clone()
        .map_or(Restart::NotConfigured, Restart::Bound);
    store.pending(Some(Pending { identity, restart }))?;
    if let Err(code) = invoke(root, "suspend", Some(&handoff.plan_id)) {
        store.pending(None)?;
        return Err(problem(code));
    }
    if let Err(error) = installer() {
        let restored = handoff
            .binding
            .as_deref()
            .map(|key| invoke(root, "restore", Some(key)));
        store.pending(None)?;
        restored.transpose().map_err(problem)?;
        return Err(error);
    }
    Ok(())
}

fn switch_live(root: &Path, handoff: Handoff) -> std::result::Result<(), String> {
    if let Some(binding) = handoff.binding {
        if !handoff.unchanged {
            invoke(root, "suspend", Some(&handoff.plan_id))?;
            invoke(root, "resume", Some(&binding))?;
        }
    }
    Ok(())
}

pub(super) fn finish(root: &Path, restart: Restart, installed: bool) -> Result<()> {
    match restart {
        Restart::PreviousUpdater if installed => {
            let handoff = plan(root).map_err(problem)?;
            switch_live(root, handoff).map_err(problem)?;
        }
        Restart::Bound(binding) => {
            let action = if installed { "resume" } else { "restore" };
            invoke(root, action, Some(&binding)).map_err(problem)?;
        }
        _ => {}
    }
    Ok(())
}

pub(crate) fn legacy(
    root: &Path,
    proof: Option<&str>,
) -> std::result::Result<Option<Value>, String> {
    let _exclusive = crate::RUNTIME_USE.try_write().map_err(|_| "SERVER_BUSY")?;
    let handoff = plan(root)?;
    if let Some(id) = proof {
        if handoff.legacy_version.is_none() || id != handoff.plan_id {
            return Err("RUNTIME_PLAN_CHANGED".into());
        }
        switch_live(root, handoff)?;
        return Ok(None);
    }
    let version = handoff.legacy_version.ok_or("SERVER_PORT_IN_USE")?;
    Ok(Some(json!({
        "planId": handoff.plan_id, "version": version, "transferStartup": handoff.transfer_startup
    })))
}
