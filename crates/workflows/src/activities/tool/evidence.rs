use super::{ToolError, ToolResult, Tx};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
struct Pull {
    head: String,
    repository: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Interface {
    interface_id: String,
    // The immutable check stores the source path. Compare it with today's registration while
    // retaining the digest format used by already-issued merge approvals.
    #[serde(skip_serializing)]
    source_path: Option<String>,
    baseline_version_id: Option<String>,
    baseline_digest: Option<String>,
    consumers: Vec<String>,
    versions: Option<Vec<Value>>,
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str, ToolError> {
    v[key]
        .as_str()
        .ok_or(ToolError::fatal("invalid stored contract evidence"))
}
fn optional_string(v: &Value, key: &str) -> Result<Option<String>, ToolError> {
    match v.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ToolError::fatal("invalid stored contract evidence")),
    }
}
fn compare_js(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn recorded(check: &Value, versions: Option<&[Value]>) -> Result<Vec<Interface>, ToolError> {
    let mut interfaces = Vec::new();
    for r in check["interfaces"]
        .as_array()
        .ok_or(ToolError::fatal("invalid stored contract evidence"))?
    {
        let id = string(r, "interfaceId")?;
        let mut consumers = Vec::new();
        for c in r["consumers"]
            .as_array()
            .ok_or(ToolError::fatal("invalid stored contract evidence"))?
        {
            consumers.push(format!(
                "{}|{}|{}",
                string(c, "consumerApplicationId")?,
                string(c, "environment")?,
                string(c, "semanticVersion")?
            ));
        }
        consumers.sort_by(|a, b| compare_js(a, b));
        let versions=versions.map(|all|{
            let mut values:Vec<_>=all.iter().filter(|v|v["interfaceId"]==id)
                .map(|v|json!({"versionId":v["versionId"],"digest":v["digest"],"compatibility":v["compatibility"],"reason":v["reason"]})).collect();
            values.sort_by(|a,b|compare_js(a["versionId"].as_str().unwrap_or(""),b["versionId"].as_str().unwrap_or(""))
                .then_with(||compare_js(a["digest"].as_str().unwrap_or(""),b["digest"].as_str().unwrap_or(""))));
            values
        });
        interfaces.push(Interface {
            interface_id: id.to_owned(),
            source_path: r["sourcePath"].as_str().map(str::to_owned),
            baseline_version_id: optional_string(r, "baselineVersionId")?,
            baseline_digest: optional_string(r, "baselineDigest")?,
            consumers,
            versions,
        });
    }
    interfaces.sort_by(|a, b| compare_js(&a.interface_id, &b.interface_id));
    Ok(interfaces)
}

fn evidence_digest(check: &Value, versions: Option<&[Value]>) -> Result<String, ToolError> {
    let before = recorded(check, versions)?;
    let snapshot = json!({"headSha":check["headSha"],"interfaces":before});
    Ok(aicos_workspace::revision(
        aicos_js_json::stringify::canonical(&snapshot).as_bytes(),
    ))
}

fn pins<'a>(
    versions: &'a [Value],
    before: Option<&str>,
    after: Option<&str>,
) -> Vec<(&'a Value, &'a Value)> {
    versions
        .iter()
        .filter(|v| {
            let id = v["versionId"].as_str();
            id != before && id != after
        })
        .map(|v| (&v["versionId"], &v["digest"]))
        .collect()
}

async fn stale(
    tx: &mut Tx,
    pr: &Pull,
    check: &Value,
    versions: Option<&[Value]>,
    bound_digest: Option<&str>,
) -> Result<Vec<&'static str>, ToolError> {
    let before = recorded(check, versions)?;
    let rows: Vec<String> = sqlx::query_scalar(include_str!(
        "../../../../api/src/resources/contract_evidence/live.sql"
    ))
    .bind(string(check, "applicationId")?)
    .bind(&pr.repository)
    .fetch_all(&mut **tx)
    .await?;
    let mut current = Vec::<Interface>::with_capacity(rows.len());
    for row in rows {
        current.push(
            serde_json::from_str(&row)
                .map_err(|_| ToolError::fatal("invalid stored contract evidence"))?,
        );
    }
    let mut reasons = vec![];
    if check["headSha"] != pr.head {
        reasons.push("head_changed");
    }
    if before
        .iter()
        .map(|i| (&i.interface_id, &i.source_path))
        .ne(current.iter().map(|i| (&i.interface_id, &i.source_path)))
    {
        reasons.push("interfaces_changed");
    }
    let mut baseline = false;
    let mut edges = false;
    let mut changed_versions = false;
    for a in &before {
        let Some(b) = current.iter().find(|i| i.interface_id == a.interface_id) else {
            continue;
        };
        baseline |= a.baseline_version_id != b.baseline_version_id
            || a.baseline_digest != b.baseline_digest;
        edges |= a.consumers != b.consumers;
        if let (Some(va), Some(vb)) = (&a.versions, &b.versions) {
            let old = a.baseline_version_id.as_deref();
            let new = b.baseline_version_id.as_deref();
            changed_versions |= pins(va, old, new) != pins(vb, old, new);
        }
    }
    if baseline {
        reasons.push("baseline_changed");
    }
    if edges {
        reasons.push("consumers_changed");
    }
    if changed_versions {
        reasons.push("versions_changed");
    }
    if before.iter().any(|i| i.versions.is_none()) {
        reasons.push("versions_not_checked");
    }
    if reasons.is_empty()
        && let Some(expected) = bound_digest
    {
        let snapshot = json!({"headSha":check["headSha"],"interfaces":before});
        let hash =
            aicos_workspace::revision(aicos_js_json::stringify::canonical(&snapshot).as_bytes());
        if hash != expected {
            reasons.push("interfaces_changed");
        }
    }
    Ok(reasons)
}

pub(super) async fn binding(tx: &mut Tx, target: &Value) -> ToolResult<Option<Value>> {
    let pr = Pull {
        head: target["headSha"].as_str().unwrap_or_default().into(),
        repository: target["repositoryId"].as_str().unwrap_or_default().into(),
    };
    let required:bool=sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM repository_merge_policies WHERE repository_id=$1::text::uuid AND require_contract_evidence)").bind(&pr.repository).fetch_one(&mut **tx).await?;
    if !required {
        return Ok(None);
    }
    let raw: String=sqlx::query_scalar(include_str!("../../../../api/src/resources/contract_evidence/check.sql")).bind(target["pullRequestId"].as_str()).bind(None::<&str>).fetch_optional(&mut **tx).await?
        .ok_or_else(||ToolError::input("contract_evidence_required: This repository requires contract evidence for merge. Run an impact check of the pull request first."))?;
    let dto: Value =
        serde_json::from_str(&raw).map_err(|_| ToolError::fatal("invalid stored impact check"))?;
    let versions = if dto["versions"].is_null() {
        None
    } else {
        Some(
            dto["versions"]
                .as_array()
                .ok_or_else(|| ToolError::fatal("invalid stored versions"))?
                .as_slice(),
        )
    };
    let reasons = stale(tx, &pr, &dto, versions, None).await?;
    if !reasons.is_empty() {
        return Err(ToolError::input(format!(
            "contract_evidence_stale: The latest impact check no longer describes the pull request ({}). Run the check again.",
            reasons.join(", ").replace('_', " ")
        )));
    }
    Ok(Some(
        json!({"checkId":dto["id"],"evidenceDigest":evidence_digest(&dto,versions)?}),
    ))
}
