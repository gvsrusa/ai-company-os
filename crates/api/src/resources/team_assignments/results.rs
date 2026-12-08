//! Staged results and the aggregate review.
//!
//! - `POST /v1/team-assignments/{id}/results`: a steward of the child stages one successor of a
//!   shared file: the path, the exact base digest it was made against (null for a new file) and
//!   an artifact the bound child run produced (its digest verified). The same path and bytes
//!   return the original (200). Nothing is published: results stay staged.
//! - `GET /v1/team-assignment-results/{id}/content`: the pinned bytes, read afresh, never cached,
//!   in a sandboxed content type; the first open by each person is recorded.
//! - `POST /v1/objectives/{objective_id}/team-assignments/resolutions`: the parent sponsor, or an
//!   owner or admin, chooses one of several staged results for one path and base. Final.
//! - `POST /v1/objectives/{objective_id}/team-assignments/reviews`: an independent reviewer (not
//!   the parent sponsor, a proposer, a submitter or a steward of the leader) who opened every
//!   selected result accepts or returns the aggregate against each of the leader's criteria. The
//!   selection of result digests and resolved conflicts is stored immutably.
use super::{
    Viewer, applied_plan, coded, digest_text, forbidden, one, plan_key,
    read::{conflicts, resolutions_of, results_of, review_block, review_dto},
    scope, sha256, shared_path, uuid_param, within,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{artifacts::RawArtifact, change::Change, input, valid_dto_uuid},
    tenants::issue,
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};
use sqlx::Row;

fn uuid_field(body: &Map<String, Value>, k: &str, errors: &mut Vec<Value>) -> String {
    match body.get(k).and_then(Value::as_str) {
        Some(s) if valid_dto_uuid(s) => s.to_ascii_lowercase(),
        _ => {
            errors.push(issue(k, "Invalid UUID"));
            String::new()
        }
    }
}

fn base_field(body: &Map<String, Value>, errors: &mut Vec<Value>) -> Option<String> {
    match body.get("baseDigest") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if digest_text(s) => Some(s.clone()),
        _ => {
            errors.push(issue(
                "baseDigest",
                "Expected the base's sha256:<hex> digest, or null for a new file",
            ));
            None
        }
    }
}

fn path_field(body: &Map<String, Value>, errors: &mut Vec<Value>) -> String {
    match body.get("path").and_then(Value::as_str) {
        Some(s) if shared_path(s) => s.to_owned(),
        _ => {
            errors.push(issue(
                "path",
                "Expected a relative path (no leading /, no . or .. segment)",
            ));
            String::new()
        }
    }
}

fn leader_field(body: &Map<String, Value>, errors: &mut Vec<Value>) -> String {
    match body.get("leaderKey").and_then(Value::as_str) {
        Some(s) if plan_key(s) => s.to_owned(),
        _ => {
            errors.push(issue("leaderKey", "Expected an assignment key of the plan"));
            String::new()
        }
    }
}

fn ineligible(detail: &str) -> Problem {
    coded("team_assignment_result_ineligible", detail)
}

pub(super) async fn stage(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    stage_inner(&app, &id, key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn stage_inner(
    app: &App,
    id: &RequestId,
    key: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let key = uuid_param("assignmentId", &key)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let path = path_field(body, &mut errors);
    let base = base_field(body, &mut errors);
    let artifact = uuid_field(body, "artifactId", &mut errors);
    input::check_keys(body, &["path", "baseDigest", "artifactId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    sqlx::query("SELECT 1 FROM team_assignments WHERE id=$1::text::uuid FOR SHARE")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
    let v = Viewer {
        user: &ctx.user,
        role: &ctx.role,
    };
    let d = one(&mut ctx.tx, &key, &v).await?.dto;
    let steward: bool =
        sqlx::query_scalar("SELECT team_mail_steward(auth.current_tenant_id(), $1::text::uuid)")
            .bind(d["child"]["taskId"].as_str())
            .fetch_one(&mut *ctx.tx)
            .await?;
    if !steward {
        return Err(forbidden(
            "team_assignment_child_steward_required",
            "Only a person who acts for the child assignment stages its results. Nothing was staged.",
        ));
    }
    let a = sqlx::query(
        "SELECT f.sha256, f.size_bytes, f.content_type,
                'sha256:'||encode(sha256(f.bytes),'hex') = f.sha256 AS intact
           FROM artifacts f WHERE f.id=$1::text::uuid AND f.run_id=$2::text::uuid AND f.kind <> 'data_export'",
    )
    .bind(&artifact)
    .bind(d["run"]["id"].as_str())
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let digest: Option<String> = a.as_ref().map(|a| a.try_get("sha256")).transpose()?;
    if let Some(digest) = &digest {
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id::text FROM team_assignment_results
              WHERE assignment_id=$1::text::uuid AND path=$2 AND digest=$3",
        )
        .bind(&key)
        .bind(&path)
        .bind(digest)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some(existing) = existing {
            let dto = result(
                &mut ctx.tx,
                d["draftId"].as_str().unwrap_or_default(),
                &existing,
            )
            .await?;
            ctx.tx.commit().await?;
            return Ok((StatusCode::OK, Entity(dto)).into_response());
        }
    }
    if d["viewer"]["canStage"] != true {
        return Err(coded(
            "team_assignment_state_conflict",
            "Results are staged only while the delegation is admitted, bound to its child run, unexpired and under an active parent. Nothing was staged.",
        ));
    }
    let Some(a) = a else {
        return Err(ineligible(
            "The artifact must be one the bound child run produced. Nothing was staged.",
        ));
    };
    if !a.try_get::<bool, _>("intact")? {
        return Err(ineligible(
            "The artifact no longer matches its recorded digest. Nothing was staged.",
        ));
    }
    let paths: Vec<String> = d["scope"]["paths"]
        .as_array()
        .map(|l| {
            l.iter()
                .filter_map(|p| p.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    if !within(&path, &paths) {
        return Err(ineligible(
            "That path is outside the delegation's permitted paths. Nothing was staged.",
        ));
    }
    // Cowork 17c: a result from a superseded seat generation or a removed seat is not staged.
    if let Some(run) = d["run"]["id"].as_str() {
        crate::resources::team_seats::refuse_superseded_run(&mut ctx.tx, run, "This result").await?;
    }
    let digest = digest.unwrap_or_default();
    if base.as_deref() == Some(digest.as_str()) {
        return Err(ineligible(
            "The result is identical to its base; there is no change to stage.",
        ));
    }
    let inserted: String = sqlx::query_scalar(
        "INSERT INTO team_assignment_results (tenant_id, company_id, assignment_id, generation, draft_id,
            leader_key, path, base_digest, artifact_id, source_run_id, digest, size_bytes, content_type,
            submitted_by)
         SELECT a.tenant_id, a.company_id, a.id, a.generation, a.draft_id, a.leader_key, $2, $3,
            $4::text::uuid, a.child_run_id, $5, $6, $7, auth.current_user_id()
           FROM team_assignments a WHERE a.id=$1::text::uuid
         RETURNING id::text",
    )
    .bind(&key)
    .bind(&path)
    .bind(&base)
    .bind(&artifact)
    .bind(&digest)
    .bind(a.try_get::<i32, _>("size_bytes")?)
    .bind(a.try_get::<&str, _>("content_type")?)
    .fetch_one(&mut *ctx.tx)
    .await?;
    // Activity carries identities and digests only, never the path.
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &inserted,
        kind: "team_assignment_result",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "team_assignment.result_staged",
        "TeamAssignmentResultStaged",
        json!({"assignmentId":key,"digest":digest,"baseDigest":base}),
        json!({"resultId":inserted,"assignmentId":key,"draftId":d["draftId"]}),
    )
    .await?;
    let dto = result(
        &mut ctx.tx,
        d["draftId"].as_str().unwrap_or_default(),
        &inserted,
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

async fn result(tx: &mut crate::resources::Tx, draft: &str, id: &str) -> Result<Value, Problem> {
    results_of(tx, draft)
        .await?
        .into_iter()
        .find(|r| r["id"] == id)
        .ok_or(Problem::Missing)
}

pub(super) async fn content(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    content_inner(&app, key, &headers)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn content_inner(app: &App, key: String, headers: &HeaderMap) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "task.write").await?;
    let key = uuid_param("resultId", &key)?;
    let r = sqlx::query(
        "SELECT r.company_id::text AS company, r.digest, f.bytes, f.content_type,
                'sha256:'||encode(sha256(f.bytes),'hex') AS computed
           FROM team_assignment_results r
           LEFT JOIN artifacts f ON f.tenant_id=r.tenant_id AND f.id=r.artifact_id
            AND f.run_id=r.source_run_id AND f.sha256=r.digest
          WHERE r.id=$1::text::uuid",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let digest: String = r.try_get("digest")?;
    if r.try_get::<Option<String>, _>("computed")?.as_deref() != Some(digest.as_str()) {
        return Err(coded(
            "team_assignment_result_inaccessible",
            "This result's bytes are no longer available as they were staged.",
        ));
    }
    sqlx::query(
        "INSERT INTO team_assignment_result_opens (tenant_id, company_id, result_id, opened_by)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, auth.current_user_id())
         ON CONFLICT DO NOTHING",
    )
    .bind(r.try_get::<&str, _>("company")?)
    .bind(&key)
    .execute(&mut *ctx.tx)
    .await?;
    let bytes: Vec<u8> = r.try_get("bytes")?;
    let mime = if r.try_get::<&str, _>("content_type")? == "image/png" {
        "image/png"
    } else {
        "text/plain; charset=utf-8"
    };
    ctx.tx.commit().await?;
    let mut response = (
        [
            (header::CONTENT_TYPE, mime.to_owned()),
            (header::CONTENT_DISPOSITION, "inline".to_owned()),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox".to_owned(),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
            (header::CACHE_CONTROL, "private, no-store".to_owned()),
            (header::ETAG, format!("\"{digest}\"")),
        ],
        bytes,
    )
        .into_response();
    response.extensions_mut().insert(RawArtifact);
    Ok(response)
}

pub(super) async fn resolve(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    req: Request,
) -> Response {
    resolve_inner(&app, &id, objective, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn resolve_inner(
    app: &App,
    id: &RequestId,
    objective: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let objective = uuid_param("objectiveId", &objective)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let draft = uuid_field(body, "draftId", &mut errors);
    let leader = leader_field(body, &mut errors);
    let path = path_field(body, &mut errors);
    let base = base_field(body, &mut errors);
    let chosen = uuid_field(body, "resultId", &mut errors);
    let note = match body.get("note") {
        None | Some(Value::Null) => None,
        v => input::text(v, "note", 1, 1000, &mut errors).map(str::to_owned),
    };
    input::check_keys(
        body,
        &[
            "draftId",
            "leaderKey",
            "path",
            "baseDigest",
            "resultId",
            "note",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (draft, company, _) = applied_plan(&mut ctx.tx, &objective, Some(&draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    let decides: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM team_assignments WHERE draft_id=$1::text::uuid AND leader_key=$2
                          AND sponsor_id=auth.current_user_id())
             OR auth.membership_role(auth.current_tenant_id()) IN ('owner','admin')",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_one(&mut *ctx.tx)
    .await?;
    if !decides {
        return Err(super::authority_required());
    }
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('team_assignment:' || $1 || ':' || $2, 0))",
    )
    .bind(&draft)
    .bind(&leader)
    .execute(&mut *ctx.tx)
    .await?;
    let results: Vec<Value> = results_of(&mut ctx.tx, &draft)
        .await?
        .into_iter()
        .filter(|r| r["leaderKey"] == leader.as_str())
        .collect();
    let existing = resolutions_of(&mut ctx.tx, &draft)
        .await?
        .into_iter()
        .find(|x| {
            x["leaderKey"] == leader.as_str()
                && x["path"] == path.as_str()
                && x["baseDigest"].as_str() == base.as_deref()
        });
    if let Some(x) = existing {
        if x["chosenResultId"] == chosen.as_str() {
            ctx.tx.commit().await?;
            return Ok((StatusCode::OK, Entity(x)).into_response());
        }
        return Err(coded(
            "team_assignment_state_conflict",
            "This conflict was already resolved with another result; a resolution is final.",
        ));
    }
    let group: Vec<&Value> = results
        .iter()
        .filter(|r| r["path"] == path.as_str() && r["baseDigest"].as_str() == base.as_deref())
        .collect();
    let mut digests: Vec<&str> = group.iter().filter_map(|r| r["digest"].as_str()).collect();
    digests.sort_unstable();
    digests.dedup();
    if digests.len() < 2 {
        return Err(coded(
            "team_assignment_state_conflict",
            "There is no conflict to resolve for that path and base.",
        ));
    }
    if !group.iter().any(|r| r["id"] == chosen.as_str()) {
        return Err(ineligible(
            "The chosen result must be one of the conflicting results for that path and base.",
        ));
    }
    let key: String = sqlx::query_scalar(
        "INSERT INTO team_assignment_resolutions (tenant_id, company_id, draft_id, leader_key, path,
            base_digest, chosen_result_id, resolved_by, note)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3, $4, $5, $6::text::uuid,
            auth.current_user_id(), $7)
         RETURNING id::text",
    )
    .bind(&company)
    .bind(&draft)
    .bind(&leader)
    .bind(&path)
    .bind(&base)
    .bind(&chosen)
    .bind(&note)
    .fetch_one(&mut *ctx.tx)
    .await?;
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "team_assignment_resolution",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "team_assignment.conflict_resolved",
        "TeamAssignmentConflictResolved",
        json!({"draftId":draft,"leaderKey":leader,"chosenResultId":chosen}),
        json!({"resolutionId":key,"objectiveId":objective,"draftId":draft}),
    )
    .await?;
    let dto = resolutions_of(&mut ctx.tx, &draft)
        .await?
        .into_iter()
        .find(|x| x["id"] == key.as_str())
        .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

pub(super) async fn aggregate(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    req: Request,
) -> Response {
    aggregate_inner(&app, &id, objective, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

/// The reviewer's verdict per criterion, which must name the leader's criteria in order.
fn verdicts(
    body: &Map<String, Value>,
    criteria: &[String],
    errors: &mut Vec<Value>,
) -> Vec<(String, bool)> {
    let given = body.get("criteria").and_then(Value::as_array);
    let list: Vec<(String, bool)> = given
        .map(|l| {
            l.iter()
                .filter_map(|c| {
                    let o = c.as_object()?;
                    (o.len() == 2).then_some(())?;
                    Some((
                        o.get("criterion")?.as_str()?.to_owned(),
                        o.get("met")?.as_bool()?,
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    if given.map(Vec::len) != Some(list.len())
        || list.len() != criteria.len()
        || list.iter().zip(criteria).any(|((c, _), want)| c != want)
    {
        errors.push(issue(
            "criteria",
            "Give {criterion, met} for each of the leader's criteria, in order",
        ));
    }
    list
}

async fn aggregate_inner(
    app: &App,
    id: &RequestId,
    objective: String,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let objective = uuid_param("objectiveId", &objective)?;
    let body = input::object(&req)?;
    let mut errors = vec![];
    let draft = uuid_field(body, "draftId", &mut errors);
    let leader = leader_field(body, &mut errors);
    let decision = match body.get("decision").and_then(Value::as_str) {
        Some(d @ ("accepted" | "returned")) => d.to_owned(),
        _ => {
            errors.push(issue("decision", "Expected accepted or returned"));
            String::new()
        }
    };
    let note = input::text(body.get("note"), "note", 1, 2000, &mut errors)
        .unwrap_or_default()
        .to_owned();
    let mut selected: Vec<String> = vec![];
    match body.get("resultIds").and_then(Value::as_array) {
        Some(l) if (1..=50).contains(&l.len()) => {
            for (i, x) in l.iter().enumerate() {
                match x.as_str().filter(|s| valid_dto_uuid(s)) {
                    Some(s) if !selected.contains(&s.to_ascii_lowercase()) => {
                        selected.push(s.to_ascii_lowercase())
                    }
                    _ => errors.push(issue(&format!("resultIds.{i}"), "Expected distinct UUIDs")),
                }
            }
        }
        _ => errors.push(issue("resultIds", "Expected 1 to 50 result ids")),
    }
    input::check_keys(
        body,
        &[
            "draftId",
            "leaderKey",
            "decision",
            "note",
            "resultIds",
            "criteria",
        ],
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (draft, company, _) = applied_plan(&mut ctx.tx, &objective, Some(&draft))
        .await?
        .ok_or(Problem::MissingDetail(
            "That plan is not an applied plan of this objective.",
        ))?;
    let l = sqlx::query(
        "SELECT t.id::text AS task_id, ARRAY(SELECT jsonb_array_elements_text(t.acceptance_criteria)) AS criteria,
                team_mail_steward(t.tenant_id, t.id) AS acts_for
           FROM plan_draft_tasks k JOIN tasks t ON t.tenant_id=k.tenant_id AND t.id=k.created_task_id
          WHERE k.draft_id=$1::text::uuid AND k.key=$2",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::MissingDetail(
        "The leader is not an assignment of this plan.",
    ))?;
    let criteria: Vec<String> = l.try_get("criteria")?;
    let verdict = verdicts(body, &criteria, &mut errors);
    if decision == "accepted" && verdict.iter().any(|(_, met)| !met) {
        errors.push(issue(
            "decision",
            "Accept only when every criterion is met; otherwise return the work",
        ));
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let author: Option<String> = sqlx::query_scalar(
        "SELECT sponsor_id::text FROM team_assignments WHERE draft_id=$1::text::uuid AND leader_key=$2
          ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(author) = author else {
        return Err(coded(
            "team_assignment_state_conflict",
            "That leader has delegated no work, so there is no aggregate to review.",
        ));
    };
    let results: Vec<Value> = results_of(&mut ctx.tx, &draft)
        .await?
        .into_iter()
        .filter(|r| r["leaderKey"] == leader.as_str())
        .collect();
    let (proposer, sponsor): (bool, bool) = sqlx::query_as(
        "SELECT coalesce(bool_or(proposed_by=auth.current_user_id()), false),
                coalesce(bool_or(sponsor_id=auth.current_user_id()), false)
           FROM team_assignments WHERE draft_id=$1::text::uuid AND leader_key=$2",
    )
    .bind(&draft)
    .bind(&leader)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let submitter = results
        .iter()
        .any(|r| r["submittedBy"] == ctx.user.as_str());
    if let Some(why) = review_block(
        aicos_authz::can(&ctx.role, "task.write"),
        l.try_get("acts_for")?,
        sponsor || author == ctx.user,
        proposer,
        submitter,
    ) {
        return Err(forbidden(
            "team_assignment_review_ineligible",
            &format!(
                "You can't review this aggregate: you are its {why}. An independent owner, admin or member reviews it. Nothing was recorded."
            ),
        ));
    }
    let mut chosen = vec![];
    for rid in &selected {
        let Some(r) = results.iter().find(|r| r["id"] == rid.as_str()) else {
            return Err(ineligible(
                "Every selected result must be a staged result of this leader's delegations.",
            ));
        };
        if r["intact"] != true {
            return Err(coded(
                "team_assignment_result_inaccessible",
                "A selected result's bytes are no longer available as they were staged.",
            ));
        }
        // Cowork 17c: a pin from a superseded seat generation or a removed seat is refused.
        if let Some(run) = r["runId"].as_str() {
            crate::resources::team_seats::refuse_superseded_run(&mut ctx.tx, run, "A selected result")
                .await?;
        }
        chosen.push(r);
    }
    let resolutions: Vec<Value> = resolutions_of(&mut ctx.tx, &draft)
        .await?
        .into_iter()
        .filter(|x| x["leaderKey"] == leader.as_str())
        .collect();
    let all_conflicts = conflicts(&results, &resolutions);
    let mut used = vec![];
    for c in &all_conflicts {
        let ids: Vec<&Value> = c["resultIds"]
            .as_array()
            .map(|l| l.iter().collect())
            .unwrap_or_default();
        let picked: Vec<&&Value> = chosen.iter().filter(|r| ids.contains(&&r["id"])).collect();
        if picked.is_empty() {
            continue;
        }
        if c["resolution"].is_null()
            || picked.len() != 1
            || picked[0]["id"] != c["resolution"]["chosenResultId"]
        {
            return Err(coded(
                "team_assignment_conflict_unresolved",
                format!(
                    "Results for {} conflict on the same base; select only the result chosen when the conflict was resolved. Nothing was recorded.",
                    c["path"].as_str().unwrap_or_default()
                ),
            ));
        }
        used.push(json!({"path":c["path"],"baseDigest":c["baseDigest"],
            "chosenResultId":c["resolution"]["chosenResultId"],"resolutionId":c["resolution"]["id"]}));
    }
    let mut paths: Vec<&str> = chosen.iter().filter_map(|r| r["path"].as_str()).collect();
    paths.sort_unstable();
    if paths.windows(2).any(|w| w[0] == w[1]) {
        return Err(coded(
            "team_assignment_conflict_unresolved",
            "Select one result per path. Nothing was recorded.",
        ));
    }
    if let Some(r) = chosen.iter().find(|r| r["openedByViewer"] != true) {
        return Err(coded(
            "team_assignment_result_unopened",
            format!(
                "Open each selected result before deciding; {} has not been opened by you. Nothing was recorded.",
                r["path"].as_str().unwrap_or_default()
            ),
        ));
    }
    let selection: Vec<Value> = chosen
        .iter()
        .map(|r| {
            json!({"resultId":r["id"],"assignmentId":r["assignmentId"],"generation":r["generation"],
                "childKey":r["childKey"],"path":r["path"],"baseDigest":r["baseDigest"],
                "digest":r["digest"],"submittedBy":r["submittedBy"]})
        })
        .collect();
    let criteria_json: Vec<Value> = verdict
        .iter()
        .map(|(c, m)| json!({"criterion":c,"met":m}))
        .collect();
    let selection_digest = sha256(&json!(["team-aggregate v1", selection]).to_string());
    let row = sqlx::query(concat!(
        "INSERT INTO team_assignment_reviews (tenant_id, company_id, objective_id, draft_id, leader_key,
            leader_task_id, author_id, reviewer_id, decision, note, selection, criteria, conflicts,
            selection_digest)
         VALUES (auth.current_tenant_id(), $1::text::uuid, $2::text::uuid, $3::text::uuid, $4,
            $5::text::uuid, $6::text::uuid, auth.current_user_id(), $7, $8, $9::text::jsonb, $10::text::jsonb,
            $11::text::jsonb, $12)
         RETURNING id::text, leader_key, author_id::text, reviewer_id::text, decision, note,
            selection::text AS selection, criteria::text AS criteria, conflicts::text AS conflicts,
            selection_digest, ",
        super::iso!("created_at"),
        " AS created_at"
    ))
    .bind(&company)
    .bind(&objective)
    .bind(&draft)
    .bind(&leader)
    .bind(l.try_get::<&str, _>("task_id")?)
    .bind(&author)
    .bind(&decision)
    .bind(&note)
    .bind(json!(selection).to_string())
    .bind(json!(criteria_json).to_string())
    .bind(json!(used).to_string())
    .bind(&selection_digest)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let dto = review_dto(&row)?;
    let key = dto["id"].as_str().unwrap_or_default().to_owned();
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "team_assignment_review",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        "team_assignment.aggregate_reviewed",
        "TeamAssignmentAggregateReviewed",
        json!({"draftId":draft,"leaderKey":leader,"decision":decision,"selectionDigest":selection_digest}),
        json!({"reviewId":key,"objectiveId":objective,"draftId":draft}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verdicts_name_each_criterion_in_order() {
        let criteria = vec!["Orders persist".to_owned(), "API documented".to_owned()];
        let body = |v: Value| {
            json!({ "criteria": v })
                .as_object()
                .cloned()
                .unwrap_or_default()
        };
        let mut e = vec![];
        let ok = verdicts(
            &body(
                json!([{"criterion":"Orders persist","met":true},{"criterion":"API documented","met":false}]),
            ),
            &criteria,
            &mut e,
        );
        assert!(e.is_empty());
        assert_eq!(ok[1], ("API documented".to_owned(), false));
        for bad in [
            json!([{"criterion":"API documented","met":true},{"criterion":"Orders persist","met":true}]),
            json!([{"criterion":"Orders persist","met":true}]),
            json!([{"criterion":"Orders persist","met":"yes"},{"criterion":"API documented","met":true}]),
            json!([{"criterion":"Orders persist","met":true,"x":1},{"criterion":"API documented","met":true}]),
        ] {
            let mut e = vec![];
            verdicts(&body(bad.clone()), &criteria, &mut e);
            assert!(!e.is_empty(), "{bad}");
        }
        let mut e = vec![];
        verdicts(&body(json!([])), &[], &mut e);
        assert!(e.is_empty());
    }
}
