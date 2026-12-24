use super::{Problem, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const ORIGIN: &str = "https://cdn.rockfoxai.com/apps/camp/production";
pub const PACKAGE_LIMIT: usize = 256 * 1024 * 1024;
const TARGETS: [(&str, &str); 4] = [
    ("windows-x64", "windows-x86_64"),
    ("windows-arm64", "windows-aarch64"),
    ("macos-x64", "darwin-x86_64"),
    ("macos-arm64", "darwin-aarch64"),
];

pub fn target() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok("windows-x64"),
        ("windows", "aarch64") => Ok("windows-arm64"),
        ("macos", "x86_64") => Ok("macos-x64"),
        ("macos", "aarch64") => Ok("macos-arm64"),
        _ => Err(Problem::Incompatible),
    }
}

pub fn installer(version: &str, target: &str) -> String {
    let ext = if target.starts_with("windows-") {
        "exe"
    } else {
        "dmg"
    };
    format!("Rockfox-Camp-{version}-{target}.{ext}")
}

pub fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn decode(value: &str) -> Result<String> {
    String::from_utf8(STANDARD.decode(value).map_err(|_| Problem::Invalid)?)
        .map_err(|_| Problem::Invalid)
}

fn signature(value: &str, name: &str, version: &str) -> Result<Signature> {
    let sig = Signature::decode(&decode(value)?).map_err(|_| Problem::Invalid)?;
    if !sig
        .trusted_comment()
        .ends_with(&format!("\tfile:{name}\tversion:{version}"))
    {
        return Err(Problem::Invalid);
    }
    Ok(sig)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pointer {
    product: String,
    pub version: String,
    revision: String,
    generation: u64,
    pub paused: bool,
    release_sha256: String,
    updater_sha256: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
pub struct Stamp {
    pub generation: u64,
    pub digest: String,
}

impl Stamp {
    pub fn accept(&self, next: &Self) -> Result<()> {
        if next.generation < self.generation || (next.generation == self.generation && self != next)
        {
            return Err(Problem::Replay);
        }
        Ok(())
    }
}

impl Pointer {
    pub fn verify(bytes: &[u8], key: &str) -> Result<(Self, Stamp)> {
        if bytes.len() > 16_384 {
            return Err(Problem::Invalid);
        }
        let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| Problem::Invalid)?;
        let payload = STANDARD
            .decode(envelope.payload)
            .map_err(|_| Problem::Invalid)?;
        let key = PublicKey::decode(&decode(key)?).map_err(|_| Problem::Invalid)?;
        let sig = Signature::decode(&decode(&envelope.signature)?).map_err(|_| Problem::Invalid)?;
        key.verify(&payload, &sig, false)
            .map_err(|_| Problem::Invalid)?;
        let meta: Self = serde_json::from_slice(&payload).map_err(|_| Problem::Invalid)?;
        if meta.product != "com.rockfox.camp"
            || !(1..=9_007_199_254_740_991).contains(&meta.generation)
            || !(hex(&meta.revision, 40) || hex(&meta.revision, 64))
            || !hex(&meta.release_sha256, 64)
            || !hex(&meta.updater_sha256, 64)
            || !sig
                .trusted_comment()
                .ends_with(&format!("\tfile:latest.payload\tversion:{}", meta.version))
        {
            return Err(Problem::Invalid);
        }
        stable(&meta.version)?;
        let stamp = Stamp {
            generation: meta.generation,
            digest: digest(&payload),
        };
        Ok((meta, stamp))
    }

    pub fn newer_than(&self, running: &str) -> Result<bool> {
        Ok(!self.paused && stable(&self.version)? > stable(running)?)
    }

    pub fn url(&self, file: &str) -> String {
        format!("{ORIGIN}/{}/{file}", self.version)
    }

    pub fn resolve(
        &self,
        release: &[u8],
        updates: &[u8],
        target: &str,
        local: &Runtime,
    ) -> Result<Plan> {
        if !self.newer_than(&local.version)? {
            return Err(Problem::Changed);
        }
        if digest(release) != self.release_sha256 || digest(updates) != self.updater_sha256 {
            return Err(Problem::Invalid);
        }
        let release: Release = serde_json::from_slice(release).map_err(|_| Problem::Invalid)?;
        let catalog: Catalog = serde_json::from_slice(updates).map_err(|_| Problem::Invalid)?;
        if release.version != self.version
            || release.tag != format!("v{}", self.version)
            || release.revision != self.revision
            || catalog.version != self.version
            || !hex(&release.payload_sha256, 64)
            || !hex(&release.payload_archive_sha256, 64)
            || release.artifacts.len() != TARGETS.len()
            || catalog.platforms.len() != TARGETS.len()
        {
            return Err(Problem::Invalid);
        }
        if release.protocol != local.camp.protocol
            || release.state_format != local.camp.state_format
        {
            return Err(Problem::Incompatible);
        }
        let mut selected = None;
        for (native, key) in TARGETS {
            let asset = release
                .artifacts
                .iter()
                .find(|x| x.target == native)
                .ok_or(Problem::Invalid)?;
            let update = catalog.platforms.get(key).ok_or(Problem::Invalid)?;
            let name = installer(&self.version, native);
            let package = name.replace(".dmg", ".app.tar.gz");
            if asset.name != name
                || !hex(&asset.sha256, 64)
                || !(1..=PACKAGE_LIMIT).contains(&asset.size)
                || update.url != self.url(&package)
                || !hex(&update.sha256, 64)
                || !(1..=PACKAGE_LIMIT).contains(&update.size)
                || (name == package && (asset.size != update.size || asset.sha256 != update.sha256))
            {
                return Err(Problem::Invalid);
            }
            // The signed pointer covers the catalog; the plugin authenticates the package bytes too.
            signature(&update.signature, &package, &self.version)?;
            if native == target {
                selected = Some((key, update.clone()));
            }
        }
        let (key, package) = selected.ok_or(Problem::Incompatible)?;
        Ok(Plan {
            key,
            package,
            catalog: serde_json::from_slice(updates).map_err(|_| Problem::Invalid)?,
            identity: Identity {
                version: self.version.clone(),
                revision: self.revision.clone(),
                payload_sha256: release.payload_sha256,
            },
        })
    }
}

fn stable(value: &str) -> Result<Version> {
    let parsed = Version::parse(value).map_err(|_| Problem::Invalid)?;
    if !parsed.pre.is_empty() || !parsed.build.is_empty() {
        return Err(Problem::Invalid);
    }
    Ok(parsed)
}

#[derive(Deserialize)]
pub struct Runtime {
    pub version: String,
    pub camp: Payload,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    pub revision: Option<String>,
    pub payload_sha256: String,
    pub files: Vec<String>,
    protocol: u32,
    state_format: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    version: String,
    tag: String,
    revision: String,
    protocol: u32,
    state_format: u32,
    payload_sha256: String,
    payload_archive_sha256: String,
    artifacts: Vec<Artifact>,
}

#[derive(Deserialize)]
struct Artifact {
    target: String,
    name: String,
    size: usize,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: String,
    #[serde(rename = "notes")]
    _notes: String,
    #[serde(rename = "pub_date")]
    _published: String,
    platforms: BTreeMap<String, Package>,
}

#[derive(Deserialize, Clone)]
pub struct Package {
    pub url: String,
    pub size: usize,
    pub sha256: String,
    pub signature: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Identity {
    pub version: String,
    pub revision: String,
    pub payload_sha256: String,
}

pub struct Plan {
    pub key: &'static str,
    pub package: Package,
    pub catalog: serde_json::Value,
    pub identity: Identity,
}

impl Plan {
    pub fn check_bytes(&self, bytes: &[u8]) -> Result<()> {
        if bytes.len() != self.package.size || digest(bytes) != self.package.sha256 {
            return Err(Problem::Corrupt);
        }
        Ok(())
    }
}
