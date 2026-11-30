use super::*;
use crate::{
    resources::{change::Change, input},
    tenants::{issue, type_name},
};
use axum::{extract::Request, http::StatusCode};

fn unavailable(detail: &str) -> Problem {
    Problem::CodedConflict(
        "publication_evidence_unavailable",
        format!("{detail} Nothing was attached."),
        None,
    )
}
struct Selection {
    check: String,
    run: String,
    number: i64,
    head: String,
    dto: Value,
    repository: String,
}
impl Selection {
    async fn load(
        ctx: &mut TenantScope,
        run: String,
        check: String,
        n: i64,
        head: &str,
    ) -> Result<Self, Problem> {
        let row=sqlx::query(concat!("SELECT outer_check.repository_id::text,(",include_str!("checks.sql")," WHERE c.id=outer_check.id) AS dto FROM run_publication_checks outer_check WHERE outer_check.run_id=$1::text::uuid AND outer_check.id=$2::text::uuid"))
            .bind(&run).bind(&check).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let dto = parse(row.try_get("dto")?)?;
        if dto["outcome"] != "verified"
            || dto["pullRequest"].is_null()
            || dto["observed"]["pullRequest"].is_null()
        {
            return Err(unavailable(
                "Only a verified check can be attached to the task.",
            ));
        }
        if dto["pullRequest"]["number"].as_i64() != Some(n)
            || dto["observed"]["pullRequest"]["headSha"] != head
        {
            return Err(Problem::PreconditionFailed(
                "That check is not at the pull request and head shown. Reload the run; nothing was attached.",
                None,
            ));
        }
        Ok(Self {
            run,
            check,
            number: n,
            head: head.into(),
            dto,
            repository: row.try_get("repository_id")?,
        })
    }
    async fn existing(&self, ctx: &mut TenantScope) -> Result<Option<Response>, Problem> {
        let raw:Option<String>=sqlx::query_scalar(concat!(include_str!("attachments.sql")," WHERE e.run_id=$1::text::uuid AND e.authorization_seq=$2 AND e.pull_request_number=$3 AND e.head_sha=$4"))
            .bind(&self.run).bind(self.dto["attemptSeq"].as_i64().ok_or(Problem::Internal)? as i32).bind(self.number as i32).bind(&self.head).fetch_optional(&mut *ctx.tx).await?;
        raw.map(|s| Ok(Entity(parse(&s)?).into_response()))
            .transpose()
    }
    async fn target(&self, ctx: &mut TenantScope) -> Result<Target, Problem> {
        let (_, t) = target(ctx, &self.run).await?;
        let t = t.map_err(|e| unavailable(e["message"].as_str().unwrap_or_default()))?;
        if self.dto["attemptSeq"] != t.seq
            || self.dto["branch"] != t.branch
            || self.dto["expected"]["baseSha"] != t.base
            || self.dto["expected"]["baseBranch"] != t.default_branch
            || self.repository != t.repository
        {
            return Err(unavailable(
                "The run’s publication attempt, branch, base or repository is not the one this check compared.",
            ));
        }
        Ok(t)
    }
    fn compare(&self, seen: &Value) -> Result<(), Problem> {
        let pr = &seen["observed"]["pullRequest"];
        if seen["outcome"] != "verified" || pr.is_null() {
            let reason = seen["outcome"]
                .as_str()
                .ok_or(Problem::Internal)?
                .replace('_', " ");
            let detail = seen["detail"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| {
                    format!(
                        ": {}",
                        String::from_utf16_lossy(&s.encode_utf16().take(200).collect::<Vec<_>>())
                    )
                })
                .unwrap_or_default();
            return Err(unavailable(&format!(
                "GitHub no longer shows the verified pull request ({reason}{detail})."
            )));
        }
        if pr["number"] != self.number
            || pr["headSha"] != self.head
            || pr["url"] != self.dto["pullRequest"]["url"]
            || pr["baseBranch"] != self.dto["expected"]["baseBranch"]
            || seen["expected"] != self.dto["expected"]
            || seen["observed"]["treeSha"] != self.dto["observed"]["treeSha"]
        {
            return Err(unavailable(
                "GitHub now shows another pull request, head, base or tree than the check you selected. Check again.",
            ));
        }
        Ok(())
    }
}
pub(crate) async fn attach(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((run, check)): Path<(String, String)>,
    req: Request,
) -> Response {
    record(&app, &id, &run, &check, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn record(
    app: &App,
    id: &RequestId,
    run: &str,
    check: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let run = uuid_param("runId", run)?;
    let check = uuid_param("checkId", check)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let number = input::positive_integer(
        obj.get("pullRequestNumber"),
        "pullRequestNumber",
        &mut errors,
    );
    let head = obj.get("headSha").and_then(Value::as_str);
    match head {
        None => errors.push(issue(
            "headSha",
            &format!(
                "Invalid input: expected string, received {}",
                type_name(obj.get("headSha"))
            ),
        )),
        Some(s)
            if s.len() != 40
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            errors.push(issue(
                "headSha",
                "Invalid string: must match pattern /^[0-9a-f]{40}$/",
            ))
        }
        _ => {}
    }
    input::check_keys(obj, &["pullRequestNumber", "headSha"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let s = Selection::load(
        &mut ctx,
        run,
        check,
        number.ok_or(Problem::Internal)?,
        head.ok_or(Problem::Internal)?,
    )
    .await?;
    if let Some(done) = s.existing(&mut ctx).await? {
        ctx.tx.commit().await?;
        return Ok(done);
    }
    let t = s.target(&mut ctx).await?;
    let token = observe::token(app, &mut ctx, &t).await?;
    ctx.tx.commit().await?;
    let (stamp, seen) = observe::read(app, &t, &token).await?;
    s.compare(&seen)?;
    let mut ctx = scope(app, req.headers(), None, "task.write").await?;
    let task:String=sqlx::query_scalar("SELECT t.id::text FROM tasks t JOIN agent_runs r ON r.task_id=t.id AND r.tenant_id=t.tenant_id WHERE r.id=$1::text::uuid FOR UPDATE OF t")
        .bind(&s.run).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if let Some(done) = s.existing(&mut ctx).await? {
        ctx.tx.commit().await?;
        return Ok(done);
    }
    let now = s.target(&mut ctx).await?;
    if now.connection != t.connection {
        return Err(unavailable(
            "The task’s repository or its connection changed during the comparison.",
        ));
    }
    let observation = observe::save(&mut ctx, &s.run, &t, stamp, &seen).await?;
    let repo = format!("{}/{}", t.owner, t.name);
    let url = seen["observed"]["pullRequest"]["url"]
        .as_str()
        .ok_or(Problem::Internal)?;
    let summary = json!({"observation":"verified_pull_request","repository":repo,"pullRequest":{"number":s.number,"url":url},
        "headSha":s.head,"baseSha":t.base,"treeSha":seen["observed"]["treeSha"],"branch":t.branch,"baseBranch":t.default_branch,"runId":s.run,
        "attemptSeq":t.seq,"selectedCheckId":s.check,"observationCheckId":observation});
    let ev:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,summary,verifier_id,observed_at)
         SELECT tenant_id,company_id,'task',$2::text::uuid,'publication_observation','github',$3,$4::text::jsonb,checked_by,date_trunc('milliseconds',checked_at) FROM run_publication_checks WHERE id=$1::text::uuid RETURNING id::text")
        .bind(&observation).bind(&task).bind(url).bind(summary.to_string()).fetch_one(&mut *ctx.tx).await?;
    let link:String=sqlx::query_scalar("INSERT INTO task_publication_evidence(tenant_id,company_id,task_id,run_id,authorization_seq,selected_check_id,observation_check_id,evidence_id,repository_id,pull_request_number,pull_request_url,head_sha,attached_by)
         SELECT tenant_id,company_id,$2::text::uuid,run_id,authorization_seq,$3::text::uuid,id,$4::text::uuid,repository_id,pull_request_number,pull_request_url,$5,checked_by
         FROM run_publication_checks WHERE id=$1::text::uuid RETURNING id::text")
        .bind(&observation).bind(&task).bind(&s.check).bind(&ev).bind(&s.head).fetch_one(&mut *ctx.tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.is_check_violation()){
            unavailable("The run recorded its pull request, or the checks changed, while GitHub was compared.")
        }else{e.into()})?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&task,kind:"task",version:1}.record(&mut ctx.tx,"task.publication_evidence.attached","TaskPublicationEvidenceAttached",
        json!({"runId":s.run,"attemptSeq":t.seq,"evidenceId":ev,"selectedCheckId":s.check,"observationCheckId":observation,"repository":repo,"pullRequestNumber":s.number,"headSha":s.head}),
        json!({"taskId":task,"runId":s.run,"evidenceId":ev})).await?;
    let dto = rows(
        &mut ctx.tx,
        &link,
        concat!(
            include_str!("attachments.sql"),
            " WHERE e.id=$1::text::uuid"
        ),
    )
    .await?
    .pop()
    .ok_or(Problem::Internal)?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
