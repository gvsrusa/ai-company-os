use super::*;
use std::collections::BTreeSet;
const LIVE: &str = concat!(
    "WITH RECURSIVE wanted AS (SELECT DISTINCT knowledge_item_id AS id FROM knowledge_receipts WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid),",
    include_str!("../../knowledge/lineage.sql"),
    include_str!("../../knowledge/corrections.sql"),
    ", ",
    include_str!("../../knowledge/correction_keys.sql"),
    " SELECT ARRAY(SELECT DISTINCT cur_id::text FROM chain ORDER BY cur_id::text) AS ids, ARRAY(SELECT key FROM keys) AS keys"
);
async fn locked(ctx: &mut TenantScope, run: &str) -> Result<Vec<String>, Problem> {
    let mut held = BTreeSet::new();
    for round in 0..=8 {
        let row = sqlx::query(LIVE)
            .bind(&ctx.tenant)
            .bind(run)
            .fetch_one(&mut *ctx.tx)
            .await?;
        let ids: Vec<String> = row.try_get("ids")?;
        let fresh = ids
            .into_iter()
            .filter(|id| held.insert(id.clone()))
            .collect::<Vec<_>>();
        if fresh.is_empty() {
            return Ok(row.try_get("keys")?);
        }
        if round == 8 {
            break;
        }
        sqlx::query("SELECT id FROM knowledge_items WHERE tenant_id=$1::text::uuid AND id=ANY($2::text[]::uuid[]) ORDER BY id FOR SHARE")
        .bind(&ctx.tenant)
        .bind(&fresh)
        .fetch_all(&mut *ctx.tx)
        .await?;
    }
    Err(Problem::CodedConflict(
        "review_knowledge_changed",
        "Knowledge this run received is being corrected right now. Try accepting again.".into(),
        None,
    ))
}
pub(super) async fn check(
    ctx: &mut TenantScope,
    accept: bool,
    run: Option<&str>,
    input: Option<&Value>,
) -> Result<(), Problem> {
    if let Some(v) = input {
        if !accept {
            return Err(invalid(
                "Only an acceptance names the knowledge it reviewed.",
                "reviewedKnowledge",
                "only on acceptance",
            ));
        }
        if v["basis"] == "no_run" {
            if run.is_some() {
                return Err(invalid(
                    "You named the run you reviewed; send the knowledge shown for that run.",
                    "reviewedKnowledge.basis",
                    "a reviewed run is named",
                ));
            }
            return Ok(());
        }
        if !run.is_some_and(|id| {
            v["runId"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(id))
        }) {
            return Err(invalid(
                "The knowledge you reviewed was shown for another run than the one you name. Check the knowledge of the run you reviewed.",
                "reviewedKnowledge.runId",
                "not the reviewed run",
            ));
        }
    }
    let Some(run) = run.filter(|_| accept) else {
        return Ok(());
    };
    let seen = input
        .map(|v| strings(&v["correctionKeys"]))
        .unwrap_or_default()
        .into_iter()
        .collect::<BTreeSet<_>>();
    let unseen = locked(ctx, run)
        .await?
        .iter()
        .filter(|s| !seen.contains(s.as_str()))
        .count();
    if unseen == 0 {
        return Ok(());
    }
    let number = if unseen == 1 {
        "one version".into()
    } else {
        format!("{unseen} versions")
    };
    let (detail, path, message) = if input.is_none() {
        (
            format!(
                "Knowledge this run received has been corrected ({number}), and this acceptance does not say the corrections were reviewed. Nothing was accepted. Check the run’s corrected knowledge, then accept again."
            ),
            "reviewedKnowledge",
            "The reviewed run’s knowledge was corrected; confirm what you reviewed.",
        )
    } else {
        (
            format!(
                "Knowledge this run received was corrected since you opened this review ({number}). Nothing was accepted. Check the refreshed list, then accept again."
            ),
            "reviewedKnowledge.correctionKeys",
            "The corrected knowledge of this run changed.",
        )
    };
    Err(Problem::CodedConflict(
        "review_knowledge_changed",
        detail,
        Some(json!([issue(path, message)])),
    ))
}
