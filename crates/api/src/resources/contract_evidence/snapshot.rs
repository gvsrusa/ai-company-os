use super::*;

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

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str, Problem> {
    v[key].as_str().ok_or(Problem::Internal)
}
fn optional_string(v: &Value, key: &str) -> Result<Option<String>, Problem> {
    match v.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(Problem::Internal),
    }
}
fn compare_js(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn recorded(check: &Value, versions: Option<&[Value]>) -> Result<Vec<Interface>, Problem> {
    let mut interfaces = Vec::new();
    for r in check["interfaces"].as_array().ok_or(Problem::Internal)? {
        let id = string(r, "interfaceId")?;
        let mut consumers = Vec::new();
        for c in r["consumers"].as_array().ok_or(Problem::Internal)? {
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

pub(super) fn evidence_digest(
    check: &Value,
    versions: Option<&[Value]>,
) -> Result<String, Problem> {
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

pub(super) async fn stale(
    tx: &mut Tx,
    pr: &Pull,
    check: &Value,
    versions: Option<&[Value]>,
    bound_digest: Option<&str>,
) -> Result<Vec<&'static str>, Problem> {
    let before = recorded(check, versions)?;
    let rows: Vec<String> = sqlx::query_scalar(include_str!("live.sql"))
        .bind(string(check, "applicationId")?)
        .bind(&pr.repository)
        .fetch_all(&mut **tx)
        .await?;
    let mut current = Vec::<Interface>::with_capacity(rows.len());
    for row in rows {
        current.push(serde_json::from_str(&row).map_err(|_| Problem::Internal)?);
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

// Parse the stored per-version schema and retain its declared field order for ETags.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Version {
    version_id: String,
    semantic_version: String,
    digest: String,
    latest: bool,
    compatibility: String,
    reason: Option<String>,
    findings: Vec<Finding>,
    finding_count: u64,
    consumers: Vec<Consumer>,
    interface_id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Finding {
    severity: String,
    rule: String,
    location: String,
    message: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Consumer {
    consumer_application_id: String,
    consumer_name: String,
    environment: String,
}

pub(in crate::resources) fn version_rows(v: &Value) -> Result<Option<Vec<Value>>, Problem> {
    if v.is_null() {
        return Ok(None);
    }
    let mut values = Vec::new();
    for raw in v.as_array().ok_or(Problem::Internal)? {
        if raw.get("reason").is_none() {
            return Err(Problem::Internal);
        }
        let row: Version = serde_json::from_value(raw.clone()).map_err(|_| Problem::Internal)?;
        if !valid_dto_uuid(&row.version_id)
            || !valid_dto_uuid(&row.interface_id)
            || !matches!(
                row.compatibility.as_str(),
                "unknown" | "compatible" | "potentially_breaking" | "breaking"
            )
            || !matches!(
                row.reason.as_deref(),
                None | Some("not_compared" | "comparison_limit")
            )
            || row.findings.len() > 20
            || row.finding_count > 9_007_199_254_740_991
            || row.consumers.iter().any(|c| {
                !valid_dto_uuid(&c.consumer_application_id)
                    || !matches!(
                        c.environment.as_str(),
                        "development" | "staging" | "production"
                    )
            })
        {
            return Err(Problem::Internal);
        }
        values.push(serde_json::to_value(row).map_err(|_| Problem::Internal)?);
    }
    Ok(Some(values))
}
