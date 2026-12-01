//! Durable private-worker stop reports, including files written by the original Node worker.
mod model;
use anyhow::{Result, ensure};
pub use model::{Body, Entry};
use model::{iso, timestamp};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

pub fn valid_report_timestamp(s: &str) -> bool {
    report_timestamp_millis(s).is_some()
}

pub fn report_timestamp_millis(s: &str) -> Option<i64> {
    timestamp(s).ok()
}

pub struct Store {
    pub dir: PathBuf,
    pub platform: String,
    pub pool_id: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Operation {
    Save {
        job_id: String,
        attempt: u8,
        body: Body,
        ttl_ms: i64,
        max_entries: usize,
    },
    Remove {
        job_id: String,
        attempt: u8,
    },
    Pending,
}

#[derive(Default, Serialize)]
pub struct Outcome {
    pub entries: Vec<Entry>,
    warnings: Vec<Warning>,
    pub full: bool,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Warning {
    Corrupt { file: String },
    Expired { job_id: String, attempt: u8 },
}

// The SHA-1 is the historical filename format. It is not used for authentication.
fn key(platform: &str, pool: &str, job: &str, attempt: u8) -> String {
    hex::encode(Sha1::digest(format!(
        "{platform}\n{pool}\n{job}\n{attempt}"
    )))
}
fn known_file(name: &str) -> bool {
    name.strip_prefix("stop-")
        .and_then(|s| s.strip_suffix(".json"))
        .is_some_and(is_hash)
}
fn is_hash(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn known_temp(name: &str) -> bool {
    name.strip_prefix(".stop-")
        .and_then(|s| s.strip_suffix(".tmp"))
        .and_then(|s| s.split_once('.'))
        .is_some_and(|(hash, id)| is_hash(hash) && id.len() == 36 && Uuid::try_parse(id).is_ok())
}
fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        r => Ok(r?),
    }
}
fn read_entry(path: &Path, name: &str) -> Result<Entry> {
    const MAX: u64 = 16 * 1024;
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_file() && meta.len() <= MAX,
        "invalid stop report file"
    );
    let mut bytes = Vec::new();
    File::open(path)?.take(MAX + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX, "oversize stop report");
    let entry: Entry = serde_json::from_slice(&bytes)?;
    entry.validate()?;
    let hash = key(
        &entry.platform,
        &entry.pool_id,
        &entry.job_id,
        entry.attempt,
    );
    ensure!(
        name == format!("stop-{hash}.json"),
        "mismatched stop report filename"
    );
    Ok(entry)
}

impl Store {
    pub fn execute(&self, op: Operation, now: i64) -> Result<Outcome> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.dir)?;
        let directory = File::open(&self.dir)?;
        ensure!(
            directory.metadata()?.is_dir(),
            "invalid stop report directory"
        );
        if directory.metadata()?.permissions().mode() & 0o077 != 0 {
            directory.set_permissions(fs::Permissions::from_mode(0o700))?;
        }
        // Serialize the capacity check and pruning with writes from other native workers.
        directory.lock()?;
        let mut outcome = Outcome::default();
        match op {
            Operation::Remove { job_id, attempt } => {
                let hash = key(&self.platform, &self.pool_id, &job_id, attempt);
                remove(&self.dir.join(format!("stop-{hash}.json")))?;
            }
            Operation::Pending => {
                self.scan(now, true, &mut outcome)?;
                outcome
                    .entries
                    .sort_by_key(|e| timestamp(&e.created_at).expect("validated date"));
            }
            Operation::Save {
                job_id,
                attempt,
                body,
                ttl_ms,
                max_entries,
            } => {
                self.scan(now, false, &mut outcome)?;
                let full = outcome.entries.len() >= max_entries;
                outcome.entries.clear();
                if full {
                    outcome.full = true;
                    return Ok(outcome);
                }
                let entry = Entry {
                    v: 1,
                    platform: self.platform.clone(),
                    pool_id: self.pool_id.clone(),
                    job_id,
                    attempt,
                    created_at: iso(now)?,
                    expires_at: iso(now
                        .checked_add(ttl_ms)
                        .ok_or_else(|| anyhow::anyhow!("stop report expiration overflow"))?)?,
                    body,
                };
                entry.validate()?;
                self.write(&directory, &entry)?;
                outcome.entries.push(entry);
            }
        }
        Ok(outcome)
    }

    fn write(&self, directory: &File, entry: &Entry) -> Result<()> {
        let hash = key(
            &entry.platform,
            &entry.pool_id,
            &entry.job_id,
            entry.attempt,
        );
        let temp = self
            .dir
            .join(format!(".stop-{hash}.{}.tmp", Uuid::new_v4()));
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)?;
        let result = (|| -> Result<()> {
            f.write_all(&serde_json::to_vec(entry)?)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&temp, self.dir.join(format!("stop-{hash}.json")))?;
            let _ = directory.sync_all();
            Ok(())
        })();
        if result.is_err() {
            let _ = remove(&temp);
        }
        result
    }

    fn scan(&self, now: i64, prune_expired: bool, out: &mut Outcome) -> Result<()> {
        for item in fs::read_dir(&self.dir)? {
            let item = item?;
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            let path = item.path();
            if known_temp(&name) {
                let modified = item
                    .metadata()
                    .ok()
                    .and_then(|s| s.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
                if modified.is_some_and(|t| i128::from(now) - t.as_millis() as i128 > 60_000) {
                    remove(&path)?;
                }
                continue;
            }
            if !known_file(&name) {
                continue;
            }
            let Ok(entry) = read_entry(&path, &name) else {
                remove(&path)?;
                out.warnings.push(Warning::Corrupt { file: name });
                continue;
            };
            if prune_expired && timestamp(&entry.expires_at)? <= now {
                remove(&path)?;
                out.warnings.push(Warning::Expired {
                    job_id: entry.job_id,
                    attempt: entry.attempt,
                });
            } else if self.platform == entry.platform && self.pool_id == entry.pool_id {
                out.entries.push(entry);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{sync::Barrier, thread};
    use tempfile::tempdir;

    const POOL: &str = "52c51460-b427-4e1a-9988-865683c42b3b";
    const LEASE: &str = "70bf6b6c-3481-44a4-afbb-1a7af484c1f7";

    #[test]
    fn concurrent_native_process_locks_enforce_capacity() {
        let dir = tempdir().unwrap();
        let store = Store {
            dir: dir.path().into(),
            platform: "https://test.local".into(),
            pool_id: POOL.into(),
        };
        let start = Barrier::new(8);
        thread::scope(|scope| {
            let handles: Vec<_> = (0..8).map(|_| scope.spawn(|| {
                let op = serde_json::from_value(json!({
                    "op":"save", "jobId":Uuid::new_v4().to_string(), "attempt":1, "ttlMs":3600000, "maxEntries":2,
                    "body":{"leaseId":LEASE, "reason":"lease_expired", "confirmedLeaseExpiresAt":null, "mutations":[]}
                })).unwrap();
                start.wait();
                store.execute(op, 1_000_000).unwrap().entries.len()
            })).collect();
            assert_eq!(
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap())
                    .sum::<usize>(),
                2
            );
        });
        assert_eq!(
            store
                .execute(Operation::Pending, 1_000_001)
                .unwrap()
                .entries
                .len(),
            2
        );
    }
}
