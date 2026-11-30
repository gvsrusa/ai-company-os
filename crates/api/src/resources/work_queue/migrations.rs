use super::*;
use std::collections::HashSet;
fn versions(pins: &[&Value], key: &str, prefix: &str) -> String {
    let mut seen = HashSet::new();
    pins.iter()
        .filter_map(|p| p[key].as_str())
        .filter(|s| seen.insert(*s))
        .map(|s| format!("{prefix}{s}"))
        .collect::<Vec<_>>()
        .join(", ")
}
pub(super) async fn collect(ctx: &mut TenantScope, q: &mut Queue<'_>) -> Result<(), Problem> {
    if !q.want("migration_ready") || !aicos_authz::can(&ctx.role, "catalog.write") {
        return Ok(());
    }
    for r in q.rows(ctx, include_str!("migrations.sql")).await? {
        let consumer = text(&r, "consumer")?;
        let iface = text(&r, "iface")?;
        let env = text(&r, "environment")?;
        let old = text(&r, "old")?;
        let pins = r["pins"].as_array().ok_or(Problem::Internal)?;
        let others = pins
            .iter()
            .filter(|p| p["env"] == env && p["id"] != r["edge_id"])
            .collect::<Vec<_>>();
        let detail = if r["state"] == "cancelled" {
            if !others.is_empty() {
                continue;
            }
            format!(
                "The migration task was cancelled. If {consumer} no longer uses {iface} in {env}, record it as no longer used, citing evidence from {env}; this retires the old dependency."
            )
        } else if let Some(p) = others.iter().find(|p| p["lifecycle"] == "active") {
            format!(
                "Migration task accepted. {consumer} depends on {iface} {} in {env}. Complete the migration with passing consumer tests from {env}; this retires the dependency on {old}.",
                text(p, "version")?
            )
        } else {
            let elsewhere = pins
                .iter()
                .filter(|p| p["env"] != env && p["lifecycle"] == "active")
                .collect::<Vec<_>>();
            let available = r["versions"]
                .as_array()
                .ok_or(Problem::Internal)?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            let needed = if available.is_empty() {
                format!(
                    "{iface} has no active version to migrate onto; publish one and record {consumer}'s dependency on it in {env}"
                )
            } else {
                format!(
                    "Record {consumer}'s dependency on an active version of {iface} ({}) in {env}",
                    available.join(", ")
                )
            };
            let found = if elsewhere.is_empty() {
                format!("No replacement dependency is recorded for {consumer} in {env}.")
            } else {
                format!(
                    "{consumer} depends on {} only in {}, not in {env}.",
                    versions(&elsewhere, "version", &format!("{iface} ")),
                    versions(&elsewhere, "env", "")
                )
            };
            let remove = if others.is_empty() {
                format!(" If it no longer uses {iface}, record it as no longer used instead.")
            } else {
                String::new()
            };
            format!(
                "Migration task accepted. {found} {needed}, then complete it with passing consumer tests from {env}.{remove}"
            )
        };
        let title = json!(format!("{consumer} off {iface} {old} ({env})"));
        let v = item(
            "migration_ready",
            record("consumer_migration", &r["id"], &title),
            detail,
            role("member"),
            &date(&r["updated_at"])?,
            link(
                "interface",
                &r["interface_id"],
                Some("lifecycle"),
                Some("migration"),
            ),
        );
        q.add_row(v, &r)?;
    }
    Ok(())
}
