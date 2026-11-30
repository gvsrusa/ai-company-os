use super::*;
use crate::resources::pool::admin::{REQUIRED, compatibility, observations};

pub(super) async fn assess(
    ctx: &mut TenantScope,
    company: &str,
    key: Option<&str>,
    agent: &str,
    enabled: bool,
    reasons: &mut Vec<Value>,
) -> Result<Value, Problem> {
    let Some(key) = key else {
        return Ok(Value::Null);
    };
    let row=sqlx::query("SELECT id::text,name,status,last_version,coalesce(last_seen_at>now()-interval '120 seconds',false) AS online,
        to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS seen FROM worker_pools WHERE company_id=$1::text::uuid AND id=$2::text::uuid")
        .bind(company).bind(key).fetch_optional(&mut *ctx.tx).await?;
    let mut dto = Value::Null;
    let mut versions = vec![];
    let mut name = "";
    if let Some(row) = &row {
        name = row.try_get("name")?;
        let status: &str = row.try_get("status")?;
        let last: Option<&str> = row.try_get("last_version")?;
        versions = observations(&mut ctx.tx, &[key.to_owned()])
            .await?
            .remove(key)
            .unwrap_or_default();
        dto = json!({"id":key,"name":name,"status":status,"online":status=="active" && row.try_get::<bool,_>("online")?,
            "lastSeenAt":row.try_get::<Option<&str>,_>("seen")?,"lastVersion":last,"versionStatus":compatibility(last,&versions),"requiredVersion":REQUIRED});
    }
    let note = if !enabled {
        Some((
            "pools_disabled",
            true,
            format!(
                "{agent} runs on a private worker pool, but pools are disabled on this deployment."
            ),
        ))
    } else if dto["status"] != "active" {
        Some((
            "pool_revoked",
            true,
            format!(
                "{agent}'s private worker pool {name} was revoked. Move them to another pool or the platform worker."
            ),
        ))
    } else if dto["online"] != true {
        let seen = dto["lastSeenAt"].as_str().map_or_else(
            || "it has never connected".to_owned(),
            |v| format!("last seen {v}"),
        );
        Some((
            "pool_offline",
            true,
            format!("The private worker pool {name} is offline ({seen}); a run would not start."),
        ))
    } else {
        let list = |s: &str| {
            versions
                .iter()
                .filter(|v| v["versionStatus"] == s)
                .filter_map(|v| v["version"].as_str())
                .collect::<Vec<_>>()
                .join(", ")
        };
        let old = list("outdated");
        match dto["versionStatus"].as_str() {
            Some("compatible") if old.is_empty() => None,
            Some("compatible") => Some((
                "pool_worker_versions_mixed",
                false,
                format!(
                    "Workers of {name} on {old} connected in the last 120 seconds beside a compatible one. Work that needs a newer release (model steps with an output allowance, workspace operations on the run's records, publication) waits for a worker at {REQUIRED} or later; the older workers take only work they support. Upgrade them so every worker can take any job."
                ),
            )),
            Some("outdated") => {
                let seen = if versions.is_empty() {
                    dto["lastVersion"].as_str().unwrap_or("")
                } else {
                    &old
                };
                Some((
                    "pool_worker_outdated",
                    true,
                    format!(
                        "The private workers that connected to {name} reported {seen}, which is older than {REQUIRED} and cannot enforce a run's output allowance, so no worker would take the run's model step. Upgrade every worker of the pool to {REQUIRED} or later and restart it; its next heartbeat clears this."
                    ),
                ))
            }
            _ => {
                let unknown = list("unknown");
                let reported = if versions.iter().any(|v| v["versionStatus"] == "unknown") {
                    &unknown
                } else {
                    dto["lastVersion"].as_str().unwrap_or("no version")
                };
                Some((
                    "pool_worker_version_unknown",
                    false,
                    format!(
                        "The private worker that connected to {name} reported {reported}, which is not a recognized release, so its compatibility is not known before it takes a job. It needs {REQUIRED} or later; an older worker refuses the job before any model call."
                    ),
                ))
            }
        }
    };
    if let Some((code, blocking, message)) = note {
        reasons.push(reason(code, blocking, message));
    }
    Ok(dto)
}
