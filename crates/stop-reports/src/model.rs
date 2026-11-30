use anyhow::{Result, ensure};
use chrono::{DateTime, SecondsFormat};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::{Uuid, Variant};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Entry {
    pub v: u8,
    pub platform: String,
    pub pool_id: String,
    pub job_id: String,
    pub attempt: u8,
    pub created_at: String,
    pub expires_at: String,
    pub body: Body,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Body {
    lease_id: String,
    reason: StopReason,
    #[serde(deserialize_with = "Option::deserialize")]
    confirmed_lease_expires_at: Option<String>,
    mutations: Vec<Mutation>,
    #[serde(
        default,
        deserialize_with = "present_string",
        skip_serializing_if = "Option::is_none"
    )]
    version: Option<String>,
}

fn present_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StopReason {
    LeaseExpired,
    RenewalRefused,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mutation {
    method: Method,
    acknowledged: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Method {
    TreeWithChanges,
    CommitToNewBranch,
    OpenPullRequest,
    MergePullRequest,
}

fn valid_uuid(s: &str) -> bool {
    let Ok(id) = Uuid::try_parse(s) else {
        return false;
    };
    s.len() == 36
        && (id.is_nil()
            || s == "ffffffff-ffff-ffff-ffff-ffffffffffff"
            || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num())))
}

pub(crate) fn timestamp(s: &str) -> Result<i64> {
    let bytes = s.as_bytes();
    ensure!(
        bytes.len() >= 20 && bytes[10] == b'T' && bytes[17] < b'6' && !s.ends_with('z'),
        "invalid stop report timestamp"
    );
    Ok(DateTime::parse_from_rfc3339(s)?.timestamp_millis())
}

pub(crate) fn iso(millis: i64) -> Result<String> {
    let time = DateTime::from_timestamp_millis(millis)
        .ok_or_else(|| anyhow::anyhow!("stop report clock out of range"))?;
    Ok(time.to_rfc3339_opts(SecondsFormat::Millis, true))
}

impl Entry {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.v == 1 && (1..=3).contains(&self.attempt),
            "invalid stop report header"
        );
        ensure!(
            (1..=300).contains(&self.platform.encode_utf16().count()),
            "invalid platform"
        );
        ensure!(
            valid_uuid(&self.pool_id)
                && valid_uuid(&self.job_id)
                && valid_uuid(&self.body.lease_id),
            "invalid stop report identifier"
        );
        timestamp(&self.created_at)?;
        timestamp(&self.expires_at)?;
        if let Some(s) = &self.body.confirmed_lease_expires_at {
            timestamp(s)?;
        }
        ensure!(self.body.mutations.len() <= 20, "too many mutations");
        if let Some(s) = &self.body.version {
            ensure!(
                (1..=100).contains(&s.encode_utf16().count()),
                "invalid worker version"
            );
        }
        Ok(())
    }
}
