//! ADR-0247: recheck one Cowork episode as its subscriber, under the subscriber's own RLS, before
//! every send attempt and on every click. The source record must still be in the state the
//! episode announced and the subscriber must still be the person it is for; otherwise the
//! episode has ended. Nothing about the record leaves this function except its app path.
use crate::{
    http::Problem,
    resources::{TenantScope, work_queue::action::Alert},
};
use serde_json::Value;

pub(in crate::resources) fn is_cowork(kind: &str) -> bool {
    matches!(
        kind,
        "turn_complete" | "needs_input" | "tool_permission" | "routine_event"
    )
}

/// The generic lock-screen sentence of a class (the company name follows).
pub(in crate::resources) fn body(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "turn_complete" => "A Cowork turn you started has ended in",
        "needs_input" => "An AI employee is waiting for your answer in",
        "tool_permission" => "A tool permission request is waiting for your decision in",
        "routine_event" => "A routine you sponsor has a new occurrence outcome in",
        _ => return None,
    })
}

/// An opaque tag: replaces an earlier alert of the same episode on this browser, names nothing.
pub(in crate::resources) fn tag(subscription: &str, episode: &str) -> String {
    let d = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{subscription}\n{episode}").as_bytes(),
    );
    format!("aicos-{}", &hex::encode(d.as_ref())[..24])
}

const ENDED: &str = "its episode is no longer current";
const INACTIVE: &str = "not actionable by the subscriber";

pub(in crate::resources) async fn resolve(
    ctx: &mut TenantScope,
    kind: &str,
    episode: &str,
    id: &str,
) -> Result<Result<Alert, &'static str>, Problem> {
    let tenant = ctx.tenant.clone();
    let alert = |path: String, company: String| Alert {
        path,
        company,
        item: Value::Null,
    };
    match kind {
        "turn_complete" => {
            if episode != format!("turn_complete:{id}") {
                return Ok(Err(ENDED));
            }
            let row: Option<(String, String, String)> = sqlx::query_as(
                "SELECT t.company_id::text,t.session_id::text,c.name
                   FROM cowork_session_turns t
                   JOIN companies c ON c.tenant_id=t.tenant_id AND c.id=t.company_id
                  WHERE t.id=$1::text::uuid AND t.actor_id=$2::text::uuid
                    AND t.state IN ('completed','failed','cancelled')",
            )
            .bind(id)
            .bind(&ctx.user)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            Ok(row
                .map(|(company, session, name)| {
                    alert(
                        format!("/t/{tenant}/c/{company}/cowork/sessions/{session}#turn-{id}"),
                        name,
                    )
                })
                .ok_or(INACTIVE))
        }
        "needs_input" | "tool_permission" => {
            if episode != format!("{kind}:{id}") {
                return Ok(Err(ENDED));
            }
            let request_kind = if kind == "needs_input" {
                "question"
            } else {
                "invocation"
            };
            let row: Option<(String, String, String)> = sqlx::query_as(
                "SELECT r.company_id::text,r.session_id::text,c.name
                   FROM cowork_turn_decision_requests r
                   JOIN cowork_session_turns t ON t.tenant_id=r.tenant_id AND t.id=r.turn_id
                   JOIN companies c ON c.tenant_id=r.tenant_id AND c.id=r.company_id
                  WHERE r.id=$1::text::uuid AND r.kind=$2 AND r.expires_at>clock_timestamp()
                    AND t.state IN ('queued','running')
                    AND NOT EXISTS (SELECT 1 FROM cowork_turn_decision_responses x
                                     WHERE x.tenant_id=r.tenant_id AND x.request_id=r.id)
                    AND auth.cowork_turn_decider(r.tenant_id,r.turn_id)",
            )
            .bind(id)
            .bind(request_kind)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            let anchor = if kind == "needs_input" { "q" } else { "inv" };
            Ok(row
                .map(|(company, session, name)| {
                    alert(
                        format!("/t/{tenant}/c/{company}/cowork/sessions/{session}#{anchor}-{id}"),
                        name,
                    )
                })
                .ok_or(INACTIVE))
        }
        "routine_event" => {
            let Some(state) = episode
                .strip_prefix(&format!("routine_event:{id}:"))
                .filter(|s| matches!(*s, "fired" | "skipped" | "denied" | "expired"))
            else {
                return Ok(Err(ENDED));
            };
            let row: Option<(String, String, String, String)> = sqlx::query_as(
                "SELECT o.company_id::text,o.routine_id::text,r.kind,c.name
                   FROM routine_occurrences o
                   JOIN routines r ON r.tenant_id=o.tenant_id AND r.id=o.routine_id
                   JOIN companies c ON c.tenant_id=o.tenant_id AND c.id=o.company_id
                   LEFT JOIN routine_revisions v ON v.tenant_id=o.tenant_id
                        AND v.routine_id=o.routine_id AND v.revision=o.routine_revision
                  WHERE o.id=$1::text::uuid AND o.state=$2
                    AND $3::text::uuid IN (CASE WHEN r.kind='one_shot' THEN r.sponsor_id
                                                ELSE v.sponsor_id END, o.requested_by)",
            )
            .bind(id)
            .bind(state)
            .bind(&ctx.user)
            .fetch_optional(&mut *ctx.tx)
            .await?;
            Ok(row
                .map(|(company, routine, routine_kind, name)| {
                    let path = if routine_kind == "one_shot" {
                        format!("/t/{tenant}/c/{company}/routines/{routine}#routine-occurrence")
                    } else {
                        format!(
                            "/t/{tenant}/c/{company}/routines/recurring/{routine}#recurring-ledger"
                        )
                    };
                    alert(path, name)
                })
                .ok_or(INACTIVE))
        }
        _ => Err(Problem::Internal),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_opaque_and_stable_per_device_and_episode() {
        let a = tag("s1", "turn_complete:x");
        assert_eq!(a, tag("s1", "turn_complete:x"));
        assert_ne!(a, tag("s2", "turn_complete:x"));
        assert!(a.starts_with("aicos-") && a.len() == 30);
        assert!(!a.contains("turn"));
    }

    #[test]
    fn bodies_name_no_content() {
        for k in [
            "turn_complete",
            "needs_input",
            "tool_permission",
            "routine_event",
        ] {
            assert!(is_cowork(k));
            assert!(body(k).is_some_and(|b| b.len() < 90));
        }
        assert!(!is_cowork("approval"));
        assert_eq!(body("approval"), None);
    }
}
