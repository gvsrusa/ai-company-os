//! Reading delegations. `GET /v1/objectives/{objective_id}/team-assignments` returns the applied
//! plan's assignments and, for every leader that works under a mandate or has delegated work,
//! its parent bound (envelope, its own spend, what its children charge, what remains), its
//! delegations with status, run, last observed heartbeat and spend, the staged results with
//! their conflicts and resolutions, and the aggregate reviews. `GET /v1/team-assignments/{id}`
//! is one delegation. Result bytes are never inlined: they are read through
//! `GET /v1/team-assignment-results/{id}/content`.
use super::{Filter, Viewer, applied_plan, bound, delegations, iso, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{Tx, query},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::BTreeMap;

pub(super) async fn one(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("assignmentId", &key)?;
        let v = Viewer {
            user: &ctx.user,
            role: &ctx.role,
        };
        let d = super::one(&mut ctx.tx, &key, &v).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(d.dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn board(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    board_inner(&app, objective, raw.unwrap_or_default(), &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

fn draft_query(raw: &str) -> Result<Option<String>, Problem> {
    let fields = query::fields(raw);
    let mut errors = vec![];
    let draft = fields
        .contains_key("draftId")
        .then(|| query::uuid(&fields, "draftId", &mut errors).map(str::to_ascii_lowercase))
        .flatten();
    if fields.keys().any(|k| k != "draftId") {
        errors.push(crate::tenants::issue("(query)", "Only draftId is accepted"));
    }
    if errors.is_empty() {
        Ok(draft)
    } else {
        Err(crate::resources::input::invalid(errors))
    }
}

const LEADERS: &str = concat!(
    r#"SELECT k.key, t.id::text AS task_id, t.title, t.state,
       ARRAY(SELECT jsonb_array_elements_text(t.acceptance_criteria)) AS criteria,
       team_mail_steward(t.tenant_id, t.id) AS acts_for,
       emp.agent_id::text AS agent_id, g.name AS agent_name,
       m.id::text AS mandate_id, m.sponsor_id::text AS sponsor_id,
       CASE WHEN m.status <> 'active' THEN 'revoked' WHEN m.expires_at <= now() THEN 'expired'
            ELSE 'active' END AS mandate_status, "#,
    iso!("m.expires_at"),
    r#" AS mandate_expires_at, m.budget_micros, m.review_share_micros
  FROM plan_draft_tasks k
  JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
  LEFT JOIN plan_draft_launches l ON l.tenant_id=k.tenant_id AND l.draft_id=k.draft_id AND l.task_id=t.id
  LEFT JOIN LATERAL (
    SELECT x.agent_id FROM agent_runs x
     WHERE x.tenant_id=t.tenant_id AND x.task_id=t.id AND x.review_of_run_id IS NULL
     ORDER BY x.created_at DESC, x.id DESC LIMIT 1) r ON true
  LEFT JOIN LATERAL (SELECT coalesce(l.agent_id, r.agent_id, t.assignee_agent_id) AS agent_id) emp ON true
  LEFT JOIN agents g ON g.tenant_id=t.tenant_id AND g.id=emp.agent_id
  LEFT JOIN LATERAL (
    SELECT x.* FROM run_mandates x
     WHERE x.tenant_id=t.tenant_id AND x.task_id=t.id
       AND ((x.status='active' AND x.expires_at > now())
            OR EXISTS (SELECT 1 FROM team_assignments a WHERE a.tenant_id=x.tenant_id AND a.parent_mandate_id=x.id))
     ORDER BY (x.status='active' AND x.expires_at > now()) DESC, x.created_at DESC, x.id DESC LIMIT 1) m ON true
 WHERE k.draft_id=$1::text::uuid
 ORDER BY k.position"#
);

const RESULTS: &str = concat!(
    r#"SELECT r.id::text, r.assignment_id::text, r.generation, a.child_key, r.leader_key, r.path, r.base_digest,
       r.artifact_id::text, r.source_run_id::text, r.digest, r.size_bytes, r.content_type,
       r.submitted_by::text, "#,
    iso!("r.created_at"),
    r#" AS created_at,
       EXISTS (SELECT 1 FROM team_assignment_result_opens o
                WHERE o.tenant_id=r.tenant_id AND o.result_id=r.id AND o.opened_by=auth.current_user_id()) AS opened,
       EXISTS (SELECT 1 FROM artifacts f WHERE f.tenant_id=r.tenant_id AND f.id=r.artifact_id AND f.sha256=r.digest) AS intact
  FROM team_assignment_results r
  JOIN team_assignments a ON a.tenant_id=r.tenant_id AND a.id=r.assignment_id
 WHERE r.draft_id=$1::text::uuid
 ORDER BY r.path, r.created_at, r.id"#
);

const RESOLUTIONS: &str = concat!(
    r#"SELECT id::text, leader_key, path, base_digest, chosen_result_id::text, resolved_by::text, note, "#,
    iso!("created_at"),
    r#" AS created_at FROM team_assignment_resolutions WHERE draft_id=$1::text::uuid"#
);

const REVIEWS: &str = concat!(
    r#"SELECT id::text, leader_key, author_id::text, reviewer_id::text, decision, note, selection::text AS selection, criteria::text AS criteria,
       conflicts::text AS conflicts, selection_digest, "#,
    iso!("created_at"),
    r#" AS created_at FROM team_assignment_reviews WHERE draft_id=$1::text::uuid
 ORDER BY created_at DESC, id DESC"#
);

/// Staged results grouped by path and base: a group with more than one digest is a conflict.
pub(super) fn conflicts(results: &[Value], resolutions: &[Value]) -> Vec<Value> {
    let mut groups: BTreeMap<(String, String), Vec<&Value>> = BTreeMap::new();
    for r in results {
        groups
            .entry((
                r["path"].as_str().unwrap_or_default().to_owned(),
                r["baseDigest"].as_str().unwrap_or_default().to_owned(),
            ))
            .or_default()
            .push(r);
    }
    groups
        .into_iter()
        .filter_map(|((path, base), list)| {
            let mut digests: Vec<&str> = list.iter().filter_map(|r| r["digest"].as_str()).collect();
            digests.sort_unstable();
            digests.dedup();
            (digests.len() > 1).then(|| {
                let resolution = resolutions
                    .iter()
                    .find(|x| {
                        x["path"] == path.as_str()
                            && x["baseDigest"].as_str().unwrap_or_default() == base
                    })
                    .cloned()
                    .unwrap_or(Value::Null);
                json!({
                    "path": path,
                    "baseDigest": if base.is_empty() { Value::Null } else { json!(base) },
                    "resultIds": list.iter().map(|r| r["id"].clone()).collect::<Vec<_>>(),
                    "resolution": resolution,
                })
            })
        })
        .collect()
}

/// Why the caller may not review a leader's aggregate, if they may not.
pub(super) fn review_block(
    writer: bool,
    acts_for_leader: bool,
    author: bool,
    proposer: bool,
    submitter: bool,
) -> Option<&'static str> {
    if !writer {
        Some("role")
    } else if author {
        Some("author")
    } else if acts_for_leader {
        Some("steward")
    } else if proposer {
        Some("proposer")
    } else if submitter {
        Some("submitter")
    } else {
        None
    }
}

pub(super) async fn results_of(tx: &mut Tx, draft: &str) -> Result<Vec<Value>, Problem> {
    sqlx::query(RESULTS)
        .bind(draft)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "assignmentId": r.try_get::<&str,_>("assignment_id")?,
                "generation": r.try_get::<i32,_>("generation")?,
                "childKey": r.try_get::<&str,_>("child_key")?,
                "leaderKey": r.try_get::<&str,_>("leader_key")?,
                "path": r.try_get::<&str,_>("path")?,
                "baseDigest": r.try_get::<Option<&str>,_>("base_digest")?,
                "artifactId": r.try_get::<&str,_>("artifact_id")?,
                "runId": r.try_get::<&str,_>("source_run_id")?,
                "digest": r.try_get::<&str,_>("digest")?,
                "sizeBytes": r.try_get::<i32,_>("size_bytes")?,
                "contentType": r.try_get::<&str,_>("content_type")?,
                "submittedBy": r.try_get::<&str,_>("submitted_by")?,
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "openedByViewer": r.try_get::<bool,_>("opened")?,
                "intact": r.try_get::<bool,_>("intact")?,
            }))
        })
        .collect()
}

pub(super) async fn resolutions_of(tx: &mut Tx, draft: &str) -> Result<Vec<Value>, Problem> {
    sqlx::query(RESOLUTIONS)
        .bind(draft)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| {
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "leaderKey": r.try_get::<&str,_>("leader_key")?,
                "path": r.try_get::<&str,_>("path")?,
                "baseDigest": r.try_get::<Option<&str>,_>("base_digest")?,
                "chosenResultId": r.try_get::<&str,_>("chosen_result_id")?,
                "by": r.try_get::<&str,_>("resolved_by")?,
                "note": r.try_get::<Option<&str>,_>("note")?,
                "at": r.try_get::<&str,_>("created_at")?,
            }))
        })
        .collect()
}

pub(super) fn review_dto(r: &sqlx::postgres::PgRow) -> Result<Value, Problem> {
    Ok(json!({
        "id": r.try_get::<&str,_>("id")?,
        "leaderKey": r.try_get::<&str,_>("leader_key")?,
        "authorId": r.try_get::<&str,_>("author_id")?,
        "reviewerId": r.try_get::<&str,_>("reviewer_id")?,
        "decision": r.try_get::<&str,_>("decision")?,
        "note": r.try_get::<&str,_>("note")?,
        "selection": serde_json::from_str::<Value>(r.try_get("selection")?).map_err(|_| Problem::Internal)?,
        "criteria": serde_json::from_str::<Value>(r.try_get("criteria")?).map_err(|_| Problem::Internal)?,
        "conflicts": serde_json::from_str::<Value>(r.try_get("conflicts")?).map_err(|_| Problem::Internal)?,
        "selectionDigest": r.try_get::<&str,_>("selection_digest")?,
        "createdAt": r.try_get::<&str,_>("created_at")?,
    }))
}

async fn board_inner(
    app: &App,
    objective: String,
    raw: String,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    let objective = uuid_param("objectiveId", &objective)?;
    let draft = draft_query(&raw)?;
    let observed: String = sqlx::query_scalar(concat!("SELECT ", iso!("now()")))
        .fetch_one(&mut *ctx.tx)
        .await?;
    let Some((draft, _, _)) = applied_plan(&mut ctx.tx, &objective, draft.as_deref()).await? else {
        if draft.is_some() {
            return Err(Problem::MissingDetail(
                "That plan is not an applied plan of this objective.",
            ));
        }
        ctx.tx.commit().await?;
        return Ok(Entity(json!({"objectiveId":objective,"draftId":null,"observedAt":observed,
            "assignments":[],"leaders":[],"viewer":{"userId":ctx.user,"writer":aicos_authz::can(&ctx.role,"task.write")}}))
        .into_response());
    };
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let writer = v.writer();
    let all = delegations(
        &mut ctx.tx,
        Filter {
            draft: Some(&draft),
            ..Filter::default()
        },
        &v,
    )
    .await?;
    let results = results_of(&mut ctx.tx, &draft).await?;
    let resolutions = resolutions_of(&mut ctx.tx, &draft).await?;
    let reviews: Vec<Value> = sqlx::query(REVIEWS)
        .bind(&draft)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(review_dto)
        .collect::<Result<_, _>>()?;
    let rows = sqlx::query(LEADERS)
        .bind(&draft)
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut assignments = vec![];
    let mut leaders = vec![];
    for r in &rows {
        let key: String = r.try_get("key")?;
        let employee = match (
            r.try_get::<Option<String>, _>("agent_id")?,
            r.try_get::<Option<String>, _>("agent_name")?,
        ) {
            (Some(i), Some(n)) => json!({"id":i,"name":n}),
            _ => Value::Null,
        };
        let acts_for: bool = r.try_get("acts_for")?;
        assignments.push(json!({"key":key,"taskId":r.try_get::<&str,_>("task_id")?,
            "title":r.try_get::<&str,_>("title")?,"state":r.try_get::<&str,_>("state")?,
            "employee":employee,"actsFor":acts_for}));
        let mine: Vec<&super::Delegation> = all
            .iter()
            .filter(|d| d.dto["leader"]["key"] == key.as_str())
            .collect();
        let mandate: Option<String> = r.try_get("mandate_id")?;
        if mandate.is_none() && mine.is_empty() {
            continue;
        }
        let parent = match &mandate {
            None => Value::Null,
            Some(m) => {
                let b = bound(&mut ctx.tx, m, None, &v).await?;
                json!({
                    "mandateId": m,
                    "sponsorId": r.try_get::<Option<&str>,_>("sponsor_id")?,
                    "status": r.try_get::<Option<&str>,_>("mandate_status")?,
                    "expiresAt": r.try_get::<Option<&str>,_>("mandate_expires_at")?,
                    "budgetMicros": b.budget,
                    "reviewShareMicros": b.review_share,
                    "envelopeMicros": b.envelope(),
                    "parentSpentMicros": b.parent_spent,
                    "childrenChargedMicros": b.children,
                    "remainingMicros": b.remaining(),
                })
            }
        };
        let own_results: Vec<Value> = results
            .iter()
            .filter(|x| x["leaderKey"] == key.as_str())
            .cloned()
            .collect();
        let own_resolutions: Vec<Value> = resolutions
            .iter()
            .filter(|x| x["leaderKey"] == key.as_str())
            .cloned()
            .collect();
        let author = mine
            .iter()
            .any(|d| d.dto["parent"]["sponsorId"] == ctx.user.as_str())
            || parent["sponsorId"] == ctx.user.as_str();
        let proposer = mine
            .iter()
            .any(|d| d.dto["proposedBy"]["userId"] == ctx.user.as_str());
        let submitter = own_results
            .iter()
            .any(|x| x["submittedBy"] == ctx.user.as_str());
        let block = review_block(writer, acts_for, author, proposer, submitter);
        let sponsor = parent["sponsorId"].as_str().unwrap_or_default();
        let decides = v.decides(sponsor)
            || mine
                .iter()
                .any(|d| v.decides(d.dto["parent"]["sponsorId"].as_str().unwrap_or_default()));
        leaders.push(json!({
            "key": key,
            "taskId": r.try_get::<&str,_>("task_id")?,
            "title": r.try_get::<&str,_>("title")?,
            "criteria": r.try_get::<Vec<String>,_>("criteria")?,
            "actsFor": acts_for,
            "parent": parent,
            "delegations": mine.iter().map(|d| d.dto.clone()).collect::<Vec<_>>(),
            "results": own_results,
            "conflicts": conflicts(&own_results, &own_resolutions),
            "reviews": reviews.iter().filter(|x| x["leaderKey"] == key.as_str()).cloned().collect::<Vec<_>>(),
            "viewer": {
                "canPropose": writer && acts_for && parent["status"] == "active",
                "canDecide": decides,
                "canReview": block.is_none() && !own_results.is_empty(),
                "reviewBlockedBy": block,
            },
        }));
    }
    let dto = json!({
        "objectiveId": objective,
        "draftId": draft,
        "observedAt": observed,
        "assignments": assignments,
        "leaders": leaders,
        "viewer": {"userId": ctx.user, "writer": writer},
    });
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conflicts_are_same_path_and_base_with_different_bytes() {
        let a = "sha256:".to_owned() + &"a".repeat(64);
        let b = "sha256:".to_owned() + &"b".repeat(64);
        let base = "sha256:".to_owned() + &"c".repeat(64);
        let results = vec![
            json!({"id":"1","path":"db/x.sql","baseDigest":base,"digest":a}),
            json!({"id":"2","path":"db/x.sql","baseDigest":base,"digest":b}),
            json!({"id":"3","path":"db/y.sql","baseDigest":null,"digest":a}),
            json!({"id":"4","path":"db/y.sql","baseDigest":null,"digest":a}),
            json!({"id":"5","path":"db/x.sql","baseDigest":null,"digest":b}),
        ];
        let c = conflicts(&results, &[]);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["resultIds"], json!(["1", "2"]));
        assert!(c[0]["resolution"].is_null());
        let resolved = conflicts(
            &results,
            &[json!({"path":"db/x.sql","baseDigest":base,"chosenResultId":"2"})],
        );
        assert_eq!(resolved[0]["resolution"]["chosenResultId"], "2");
    }

    #[test]
    fn self_review_is_blocked_in_a_stable_order() {
        assert_eq!(
            review_block(false, false, false, false, false),
            Some("role")
        );
        assert_eq!(review_block(true, true, true, true, true), Some("author"));
        assert_eq!(review_block(true, true, false, true, true), Some("steward"));
        assert_eq!(
            review_block(true, false, false, true, false),
            Some("proposer")
        );
        assert_eq!(
            review_block(true, false, false, false, true),
            Some("submitter")
        );
        assert_eq!(review_block(true, false, false, false, false), None);
    }

    #[test]
    fn the_board_query_is_strict() {
        assert!(draft_query("").is_ok_and(|d| d.is_none()));
        assert!(
            draft_query("draftId=0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B")
                .is_ok_and(|d| d.as_deref() == Some("0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b"))
        );
        assert!(draft_query("draftId=x").is_err());
        assert!(draft_query("leader=api").is_err());
    }
}
