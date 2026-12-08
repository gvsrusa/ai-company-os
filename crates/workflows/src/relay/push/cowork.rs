//! ADR-0247 (Cowork 19d): plan the four Cowork classes from the source record a signal names.
//! The signal (0243) carries only the source identity; recipients come from the record as it
//! stands now, so a replayed or late signal plans nothing for a source that has moved on.
use super::*;

pub(super) async fn candidates(tx: &mut Tx, ev: &Event) -> Result<Vec<Candidate>> {
    let Ok(record) = Uuid::parse_str(&ev.record) else {
        return Ok(vec![]);
    };
    let record = record.to_string();
    let kind = match (ev.kind.as_str(), ev.payload["kind"].as_str()) {
        ("CoworkTurnEnded", _) => "turn_complete",
        ("CoworkDecisionRequested", Some("question")) => "needs_input",
        ("CoworkDecisionRequested", Some("invocation")) => "tool_permission",
        ("RoutineOccurrenceDecided", _) => return routine(tx, &record).await,
        _ => return Ok(vec![]),
    };
    let row: Option<(String, Vec<String>)> = sqlx::query_as(
        "SELECT company_id::text, recipients::text[] FROM auth.cowork_push_recipients($1, $2::text::uuid)",
    )
    .bind(kind)
    .bind(&record)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((company, recipients)) = row else {
        return Ok(vec![]);
    };
    let record_type = if kind == "turn_complete" {
        "cowork_turn"
    } else {
        "cowork_decision"
    };
    Ok(vec![(
        kind.to_owned(),
        record_type.to_owned(),
        record.clone(),
        company,
        format!("{kind}:{record}"),
        Some(recipients),
    )])
}

/// A decided occurrence alerts the routine's sponsor (the one-shot's, or the revision's) and the
/// person who asked for a manual run, once per occurrence and outcome.
async fn routine(tx: &mut Tx, record: &str) -> Result<Vec<Candidate>> {
    Ok(sqlx::query_as(
        "SELECT 'routine_event','routine_occurrence',o.id::text,o.company_id::text,
                'routine_event:'||o.id||':'||o.state,
                ARRAY(SELECT DISTINCT u::text FROM unnest(ARRAY[
                  CASE WHEN r.kind='one_shot' THEN r.sponsor_id ELSE v.sponsor_id END,
                  o.requested_by]) u WHERE u IS NOT NULL)
           FROM routine_occurrences o
           JOIN routines r ON r.tenant_id=o.tenant_id AND r.id=o.routine_id
           LEFT JOIN routine_revisions v ON v.tenant_id=o.tenant_id AND v.routine_id=o.routine_id
                AND v.revision=o.routine_revision
          WHERE o.id=$1::text::uuid AND o.state IN ('fired','skipped','denied','expired')",
    )
    .bind(record)
    .fetch_all(&mut **tx)
    .await?)
}
