//! Validate stored approval targets, including the bindings older approvals may omit.
use crate::http::parsed_uuid;
use serde_json::Value;

fn shape(v: &Value, required: &[&str], optional: &[&str]) -> bool {
    v.as_object().is_some_and(|obj| {
        required.iter().all(|k| obj.contains_key(*k))
            && obj
                .keys()
                .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
    })
}
fn text(v: &Value, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= max)
}
fn uuid(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        parsed_uuid(s).is_some()
            || matches!(
                s,
                "00000000-0000-0000-0000-000000000000" | "ffffffff-ffff-ffff-ffff-ffffffffffff"
            )
    })
}
fn hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn digest(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .is_some_and(|s| hex(s, 64))
}
fn positive(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    (n.fract() == 0. && (1.0..=9_007_199_254_740_991.).contains(&n)).then_some(n as i64)
}
fn checks(v: &Value) -> bool {
    shape(v, &["policyVersion", "policyDigest", "runs"], &[])
        && positive(&v["policyVersion"]).is_some()
        && digest(&v["policyDigest"])
        && v["runs"].as_array().is_some_and(|runs| {
            (1..=25).contains(&runs.len())
                && runs.iter().all(|r| {
                    shape(r, &["name", "appId", "checkRunId"], &[])
                        && text(&r["name"], 200)
                        && text(&r["checkRunId"], 40)
                        && (r["appId"].is_null()
                            || r["appId"].as_str().is_some_and(|s| {
                                (1..=20).contains(&s.len())
                                    && !s.starts_with('0')
                                    && s.bytes().all(|b| b.is_ascii_digit())
                            }))
                })
        })
}

pub(super) struct Target<'a> {
    pub(super) raw: &'a Value,
    pub(super) mode: &'a str,
    pub(super) version: i64,
    pub(super) repository: &'a str,
    pub(super) owner: &'a str,
    pub(super) repo: &'a str,
    pub(super) number: i64,
}

impl<'a> Target<'a> {
    pub(super) fn parse(v: &'a Value) -> Option<Self> {
        if !shape(
            v,
            &[
                "pullRequestId",
                "repositoryId",
                "owner",
                "repo",
                "number",
                "headSha",
                "baseBranch",
            ],
            &["contractEvidence", "requiredChecks", "mergeMode"],
        ) || !uuid(&v["pullRequestId"])
            || !uuid(&v["repositoryId"])
            || !text(&v["owner"], 100)
            || !text(&v["repo"], 100)
            || !text(&v["baseBranch"], 200)
            || !hex(v["headSha"].as_str()?, 40)
        {
            return None;
        }
        if let Some(e) = v.get("contractEvidence")
            && !(shape(e, &["checkId", "evidenceDigest"], &[])
                && uuid(&e["checkId"])
                && digest(&e["evidenceDigest"]))
        {
            return None;
        }
        if v.get("requiredChecks").is_some_and(|b| !checks(b)) {
            return None;
        }
        let (mode, version) = if let Some(b) = v.get("mergeMode") {
            if !shape(b, &["mode", "version"], &[]) {
                return None;
            }
            let mode = b["mode"].as_str()?;
            if !matches!(mode, "direct" | "external") {
                return None;
            }
            (mode, positive(&b["version"])?)
        } else {
            ("direct", 0)
        };
        Some(Self {
            raw: v,
            mode,
            version,
            repository: v["repositoryId"].as_str()?,
            owner: v["owner"].as_str()?,
            repo: v["repo"].as_str()?,
            number: positive(&v["number"])?,
        })
    }
}
