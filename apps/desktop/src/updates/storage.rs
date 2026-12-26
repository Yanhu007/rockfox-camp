use super::{
    manifest::{digest, Identity, Runtime, Stamp},
    Problem, Result,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

#[derive(Default, Deserialize, Serialize)]
struct Record {
    highest: Option<Stamp>,
    manual_download: bool,
    remind_after: u64,
    notified: bool,
    pending: Option<Pending>,
}

#[derive(Deserialize, Serialize)]
pub struct Pending {
    #[serde(flatten)]
    pub identity: Identity,
    #[serde(default)]
    pub restart: Restart,
}

#[derive(Default, Deserialize, Serialize, Debug, PartialEq)]
pub enum Restart {
    // 0.1.3 and 0.1.4 saved the target identity but left the service running.
    #[default]
    PreviousUpdater,
    NotConfigured,
    Bound(String),
}

pub struct Store {
    pub directory: PathBuf,
    record: Record,
}

fn read(path: &Path, limit: usize) -> Result<Option<Vec<u8>>> {
    let info = match path.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    if !info.is_file() || info.len() > limit as u64 {
        return Err(Problem::Corrupt);
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(Problem::Corrupt);
    }
    Ok(Some(bytes))
}

fn write(directory: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(directory.join(name))
        .map_err(|_| Problem::Storage)?;
    Ok(())
}

impl Store {
    pub fn open(directory: PathBuf) -> Result<Self> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(&directory)?;
        let info = directory.symlink_metadata()?;
        if !info.is_dir() {
            return Err(Problem::Storage);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if info.permissions().mode() & 0o077 != 0 {
                return Err(Problem::Storage);
            }
        }
        let record = match read(&directory.join("state.json"), 16_384)? {
            Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| Problem::Storage)?,
            None => Record::default(),
        };
        Ok(Self { directory, record })
    }

    fn save(&self) -> Result<()> {
        let json = serde_json::to_vec(&self.record).map_err(|_| Problem::Storage)?;
        write(&self.directory, "state.json", &json)
    }

    pub fn accept(&mut self, stamp: &Stamp) -> Result<()> {
        if let Some(previous) = &self.record.highest {
            previous.accept(stamp)?;
            if previous == stamp {
                return Ok(());
            }
        }
        self.discard()?;
        self.record.highest = Some(stamp.clone());
        self.record.remind_after = 0;
        self.record.notified = false;
        self.save()
    }

    pub fn automatic(&self) -> bool {
        !self.record.manual_download
    }

    pub fn set_automatic(&mut self, automatic: bool) -> Result<()> {
        self.record.manual_download = !automatic;
        self.save()
    }

    pub fn defer(&mut self, until: u64) -> Result<()> {
        self.record.remind_after = until;
        self.record.notified = false;
        self.save()
    }

    pub fn deferred(&self, now: u64) -> bool {
        now < self.record.remind_after
    }

    pub fn should_notify(&mut self, now: u64) -> Result<bool> {
        if self.record.notified || self.deferred(now) {
            return Ok(false);
        }
        self.record.notified = true;
        self.save()?;
        Ok(true)
    }

    pub fn cache(&self, bytes: &[u8]) -> Result<()> {
        write(&self.directory, "package.bin", bytes)
    }

    pub fn cached(&self, limit: usize) -> Result<Option<Vec<u8>>> {
        read(&self.directory.join("package.bin"), limit)
    }

    pub fn discard(&self) -> Result<()> {
        match fs::remove_file(self.directory.join("package.bin")) {
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            result => Ok(result?),
        }
    }

    pub fn pending(&mut self, pending: Option<Pending>) -> Result<()> {
        self.record.pending = pending;
        self.save()
    }

    pub fn reconcile(
        &mut self,
        local: &Runtime,
        root: &Path,
        finish: impl FnOnce(Restart, bool) -> Result<()>,
    ) -> Result<Option<(bool, Option<Problem>)>> {
        let Some(pending) = self.record.pending.take() else {
            return Ok(None);
        };
        let expected = pending.identity;
        let verified = verify_installed(root, local)?;
        let matched = verified
            && local.version == expected.version
            && local.camp.revision.as_ref() == Some(&expected.revision)
            && local.camp.payload_sha256 == expected.payload_sha256;
        let problem = if verified {
            finish(pending.restart, matched).err()
        } else {
            Some(Problem::Corrupt)
        };
        self.discard()?;
        self.save()?;
        Ok(Some((matched, problem)))
    }
}

// Use the inventory compiled into this executable, never paths supplied by a download or a webview.
pub(super) fn verify_installed(root: &Path, local: &Runtime) -> Result<bool> {
    let Some(package) = read(&root.join("package.json"), 1024 * 1024)? else {
        return Ok(false);
    };
    let installed: Runtime = serde_json::from_slice(&package).map_err(|_| Problem::Corrupt)?;
    if installed.version != local.version || installed.camp != local.camp {
        return Ok(false);
    }
    let mut digest_all = Sha256::new();
    for name in &local.camp.files {
        let Some(file) = read(&root.join(name), 32 * 1024 * 1024)? else {
            return Ok(false);
        };
        digest_all.update(format!("{name}\0{}\n", digest(&file)));
    }
    Ok(hex::encode(digest_all.finalize()) == local.camp.payload_sha256)
}
