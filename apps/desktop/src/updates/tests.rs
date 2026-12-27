use super::*;
use manifest::{digest, Identity};
use serde_json::{json, Value};
use std::fs;
use storage::{Pending, Restart};

// The public v0.1.2 signed feed, with no keys for signing and no executable files.
const POINTER: &[u8] = include_bytes!("../../../../test/fixtures/updates/latest.json");
const RELEASE: &str = include_str!("../../../../test/fixtures/updates/release.json");
const CATALOG: &str = include_str!("../../../../test/fixtures/updates/updater.json");

fn config() -> Value {
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    config["plugins"]["updater"].clone()
}

fn pointer() -> (Pointer, Stamp) {
    Pointer::verify(POINTER, config()["pubkey"].as_str().unwrap()).unwrap()
}

fn local() -> Runtime {
    let mut runtime: Runtime =
        serde_json::from_str(include_str!("../../gen/runtime/package.json")).unwrap();
    runtime.version = "0.1.0".into();
    runtime
}

fn resolve(pointer: &Pointer, target: &str, local: &Runtime) -> Result<Plan> {
    pointer.resolve(
        RELEASE.replace("\r\n", "\n").as_bytes(),
        CATALOG.replace("\r\n", "\n").as_bytes(),
        target,
        local,
    )
}

fn updater_app(version: &str) -> tauri::App<tauri::test::MockRuntime> {
    use tauri::test::{mock_builder, mock_context, noop_assets};
    let mut context = mock_context(noop_assets());
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), config());
    context.package_info_mut().version = version.parse().unwrap();
    mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap()
}

#[test]
fn signed_feed_selects_the_correct_native_package_without_another_request() {
    let local = local();
    let (pointer, _) = pointer();
    let app = updater_app(&local.version);
    for native in ["windows-x64", "windows-arm64", "macos-x64", "macos-arm64"] {
        let plan = resolve(&pointer, native, &local).unwrap();
        let builder = app
            .updater_builder()
            .configure_client(|_| panic!("unexpected network request"));
        let update = plugin_update(builder, &pointer, &plan, &local.version).unwrap();
        let extension = if native.starts_with("macos") {
            "app.tar.gz"
        } else {
            "exe"
        };
        assert!(update
            .download_url
            .path()
            .ends_with(&format!("-{native}.{extension}")));
        assert!(update.verify(b"corrupted file").is_err());
        assert_eq!(plan.check_bytes(b"truncated"), Err(Problem::Corrupt));
        if let Some(dir) = std::env::var_os("CAMP_TEST_UPDATE_ASSETS") {
            let name = format!("Rockfox-Camp-0.1.2-{native}.{extension}");
            let bytes = fs::read(std::path::Path::new(&dir).join(&name)).unwrap();
            plan.check_bytes(&bytes).unwrap();
            update.verify(&bytes).unwrap();
            if native.starts_with("macos") {
                let scratch = tempfile::tempdir().unwrap();
                platform::unpack_mac(scratch.path(), &bytes).unwrap();
            }
            println!("Verified offline update: {name}");
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a signed macOS baseline and offline Camp update snapshot"]
fn install_signed_mac_update_on_disposable_copy() {
    use std::process::Command;
    let source = PathBuf::from(std::env::var_os("CAMP_TEST_MAC_UPDATE").unwrap());
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let bundle = root.join("Rockfox Camp.app");
    let exe = bundle.join("Contents/MacOS/rockfox-camp");
    let runtime = bundle.join("Contents/Resources/runtime");
    // The fixture supplies only inputs, never the installation destination.
    assert!(Command::new("/usr/bin/ditto")
        .arg(source.join("Rockfox Camp.app"))
        .arg(&bundle)
        .status()
        .unwrap()
        .success());
    assert_eq!(exe.canonicalize().unwrap(), exe);
    let installed = || {
        let package: Runtime =
            serde_json::from_slice(&fs::read(runtime.join("package.json")).unwrap()).unwrap();
        let version = Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
            .arg(bundle.join("Contents/Info.plist"))
            .output()
            .unwrap();
        assert!(version.status.success());
        assert_eq!(
            String::from_utf8_lossy(&version.stdout).trim(),
            package.version
        );
        package
    };
    let local = installed();
    let read = |name: &str| fs::read(source.join(name)).unwrap();
    let (pointer, _) =
        Pointer::verify(&read("latest.json"), config()["pubkey"].as_str().unwrap()).unwrap();
    let native = target().unwrap();
    let plan = pointer
        .resolve(&read("release.json"), &read("updater.json"), native, &local)
        .unwrap();
    let app = updater_app(&local.version);
    let builder = app
        .updater_builder()
        .executable_path(&exe)
        .configure_client(|_| panic!("unexpected network request"));
    let update = plugin_update(builder, &pointer, &plan, &local.version).unwrap();
    let name = installer(&pointer.version, native).replace(".dmg", ".app.tar.gz");
    let bytes = read(&name);
    plan.check_bytes(&bytes).unwrap();
    update.verify(&bytes).unwrap();
    tauri::async_runtime::block_on(platform::verify_mac_at(&exe, &root, &bytes)).unwrap();
    assert!(storage::verify_installed(&runtime, &local).unwrap());
    assert!(update.install(b"corrupted file").is_err());
    assert!(storage::verify_installed(&runtime, &local).unwrap());
    update.install(&bytes).unwrap();
    assert!(Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(&bundle)
        .status()
        .unwrap()
        .success());
    assert!(Command::new("/usr/sbin/spctl")
        .args(["--assess", "--type", "execute"])
        .arg(&bundle)
        .status()
        .unwrap()
        .success());
    let next = installed();
    assert_eq!(next.version, plan.identity.version);
    assert_eq!(next.camp.revision, Some(plan.identity.revision));
    assert_eq!(next.camp.payload_sha256, plan.identity.payload_sha256);
    assert!(storage::verify_installed(&runtime, &next).unwrap());
    println!(
        "Verified {native} bundle: {} -> {}",
        local.version, next.version
    );
}

#[test]
fn changed_metadata_pause_downgrade_and_incompatible_service_block_updates() {
    let (mut pointer, _) = pointer();
    let mut changed: Value = serde_json::from_slice(POINTER).unwrap();
    let mut payload = changed["payload"].as_str().unwrap().to_owned();
    payload.replace_range(40..44, "AAAA");
    changed["payload"] = json!(payload);
    assert!(matches!(
        Pointer::verify(
            &serde_json::to_vec(&changed).unwrap(),
            config()["pubkey"].as_str().unwrap()
        ),
        Err(Problem::Invalid)
    ));
    let local = local();
    assert!(matches!(
        pointer.resolve(b"{}", CATALOG.as_bytes(), "windows-x64", &local),
        Err(Problem::Invalid)
    ));
    assert!(!pointer.newer_than("0.1.2").unwrap());
    assert!(!pointer.newer_than("0.1.10").unwrap());
    pointer.paused = true;
    assert!(matches!(
        resolve(&pointer, "windows-x64", &local),
        Err(Problem::Changed)
    ));
    pointer.paused = false;
    let mut data: Value =
        serde_json::from_str(include_str!("../../gen/runtime/package.json")).unwrap();
    data["version"] = json!(local.version);
    data["camp"]["stateFormat"] = json!(999);
    assert!(matches!(
        resolve(
            &pointer,
            "windows-x64",
            &serde_json::from_value(data).unwrap()
        ),
        Err(Problem::Incompatible)
    ));
    pointer.version = "0.2.0-rc.1".into();
    assert_eq!(pointer.newer_than("0.1.0"), Err(Problem::Invalid));
}

#[test]
fn even_a_catalog_matching_the_pointer_must_use_the_exact_production_targets() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let envelope: Value = serde_json::from_slice(POINTER).unwrap();
    let raw = STANDARD
        .decode(envelope["payload"].as_str().unwrap())
        .unwrap();
    let mut fields: Value = serde_json::from_slice(&raw).unwrap();
    let release = RELEASE.replace("\r\n", "\n");
    let local = local();
    for field in ["url", "signature", "size", "sha256"] {
        let mut catalog: Value = serde_json::from_str(CATALOG).unwrap();
        let entry = &mut catalog["platforms"]["windows-x86_64"];
        entry[field] = match field {
            "url" => json!("https://example.invalid/setup.exe"),
            "signature" => json!("not-a-signature"),
            "size" => json!(0),
            _ => json!("1".repeat(64)),
        };
        let bytes = serde_json::to_vec(&catalog).unwrap();
        fields["updaterSha256"] = json!(digest(&bytes));
        let pointer: Pointer = serde_json::from_value(fields.clone()).unwrap();
        assert!(matches!(
            pointer.resolve(release.as_bytes(), &bytes, "macos-arm64", &local),
            Err(Problem::Invalid)
        ));
    }
}

#[test]
fn the_accepted_generation_reminder_and_cache_survive_restarts_but_not_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Store::open(dir.path().join("updates")).unwrap();
    let (_, stamp) = pointer();
    let mut store = open();
    store.accept(&stamp).unwrap();
    store.cache(b"previous").unwrap();
    store.set_automatic(false).unwrap();
    assert!(store.should_notify(10).unwrap());
    assert!(!open().should_notify(20).unwrap());
    store.defer(50).unwrap();
    let mut reopened = open();
    assert!(!reopened.should_notify(40).unwrap());
    assert!(reopened.should_notify(50).unwrap());
    assert_eq!(
        reopened.accept(&Stamp {
            generation: stamp.generation - 1,
            ..stamp.clone()
        }),
        Err(Problem::Replay)
    );
    assert_eq!(
        reopened.accept(&Stamp {
            digest: digest(b"conflict"),
            ..stamp.clone()
        }),
        Err(Problem::Replay)
    );
    assert_eq!(reopened.cached(8).unwrap().unwrap(), b"previous");
    assert_eq!(reopened.cached(7), Err(Problem::Corrupt));
    reopened
        .accept(&Stamp {
            generation: stamp.generation + 1,
            digest: digest(b"replacement"),
        })
        .unwrap();
    assert!(!open().automatic());
    assert!(open().cached(8).unwrap().is_none());
    assert!(open().should_notify(51).unwrap());
}

#[test]
fn installation_needs_a_ready_matching_offer_and_a_verified_restart() {
    let mut view = View::new(true);
    view.proof = Some("offer".into());
    view.phase = Phase::Available;
    assert_eq!(
        view.authorize(Action::Install, Some("offer")),
        Err(Problem::Changed)
    );
    view.phase = Phase::Ready;
    assert_eq!(
        view.authorize(Action::Install, Some("other")),
        Err(Problem::Changed)
    );
    assert!(view.authorize(Action::Install, Some("offer")).is_ok());
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut store = Store::open(root.join("updates")).unwrap();
    let revision = "a".repeat(40);
    let hash = digest(format!("page.js\0{}\n", digest(b"original")).as_bytes());
    let data = json!({"version":"0.1.2","camp":{"revision":revision, "payloadSha256":hash,
        "files":["page.js"], "protocol":1, "stateFormat":1}});
    let expected = Identity {
        version: "0.1.2".into(),
        revision,
        payload_sha256: hash,
    };
    fs::write(root.join("package.json"), data.to_string()).unwrap();
    let local = serde_json::from_value(data).unwrap();
    for (file, ok) in [("original", true), ("tampered", false)] {
        fs::write(root.join("page.js"), file).unwrap();
        store
            .pending(Some(Pending {
                identity: expected.clone(),
                restart: Restart::Bound("original-slot".into()),
            }))
            .unwrap();
        let mut reopened = Store::open(root.join("updates")).unwrap();
        let result = reopened
            .reconcile(&local, root, |restart, installed| {
                assert!(ok && installed, "never execute a changed payload");
                assert_eq!(restart, Restart::Bound("original-slot".into()));
                Ok(())
            })
            .unwrap();
        assert_eq!(result, Some((ok, (!ok).then_some(Problem::Corrupt))));
        assert_eq!(
            reopened
                .reconcile(&local, root, |_, _| panic!("replayed"))
                .unwrap(),
            None
        );
    }
    fs::write(root.join("page.js"), "original").unwrap();
    store
        .pending(Some(Pending {
            identity: Identity {
                version: "0.1.3".into(),
                ..expected.clone()
            },
            restart: Restart::Bound("old-version".into()),
        }))
        .unwrap();
    let restored = store
        .reconcile(&local, root, |restart, installed| {
            assert!(!installed);
            assert_eq!(restart, Restart::Bound("old-version".into()));
            Ok(())
        })
        .unwrap();
    assert_eq!(restored, Some((false, None)));

    let path = root.join("updates/state.json");
    let mut old: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    old["pending"] = json!(expected);
    fs::write(path, old.to_string()).unwrap();
    let mut previous = Store::open(root.join("updates")).unwrap();
    let result = previous
        .reconcile(&local, root, |restart, installed| {
            assert!(installed);
            assert_eq!(restart, Restart::PreviousUpdater);
            Err(Problem::ServiceBusy)
        })
        .unwrap();
    assert_eq!(result, Some((true, Some(Problem::ServiceBusy))));
}

#[test]
fn installer_waits_for_the_service_and_restores_it_on_failure() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let node = if cfg!(windows) { "node.exe" } else { "node" };
    let staged = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("gen/runtime");
    fs::copy(staged.join(node), root.join(node)).unwrap();
    fs::create_dir_all(root.join("packages/bootstrap")).unwrap();
    fs::write(root.join("packages/bootstrap/desktop-update.mjs"), r#"
        import { existsSync, readFileSync, writeFileSync } from 'node:fs';
        const [action, proof] = process.argv.slice(2);
        const result = { ok: true };
        if (action === 'plan') {
            result.data = { planId: 'instance', binding: 'slot', unchanged: true };
        } else if (action === 'suspend' && proof === 'instance') {
            if (!JSON.parse(readFileSync('updates/state.json')).pending) throw new Error('no restart record');
            if (existsSync('busy')) Object.assign(result, { ok: false, code: 'SERVER_BUSY' });
            else writeFileSync('status', 'stopped');
        } else if (['restore', 'resume'].includes(action) && proof === 'slot') {
            writeFileSync('status', action);
        } else throw new Error('unexpected service action');
        console.log(JSON.stringify(result));
        if (!result.ok) process.exitCode = 1;
    "#).unwrap();
    let mut store = Store::open(root.join("updates")).unwrap();
    let expected = Identity {
        version: "0.2.0".into(),
        revision: "a".repeat(40),
        payload_sha256: digest(b"candidate"),
    };
    let status = || fs::read_to_string(root.join("status")).unwrap();
    fs::write(root.join("busy"), "").unwrap();
    assert_eq!(
        service::install(root, &mut store, expected.clone(), || panic!("busy")),
        Err(Problem::ServiceBusy)
    );
    assert!(!root.join("status").exists());
    fs::remove_file(root.join("busy")).unwrap();
    let failure = service::install(root, &mut store, expected.clone(), || {
        assert_eq!(status(), "stopped");
        Err(Problem::Install)
    });
    assert_eq!(failure, Err(Problem::Install));
    assert_eq!(status(), "restore");
    assert_eq!(
        store
            .reconcile(&local(), root, |_, _| panic!("replayed"))
            .unwrap(),
        None
    );
    service::install(root, &mut store, expected, || Ok(())).unwrap();
    assert_eq!(status(), "stopped");
    service::finish(root, Restart::Bound("slot".into()), true).unwrap();
    assert_eq!(status(), "resume");
}
