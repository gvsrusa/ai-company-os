use super::{
    App, Change, Extension, HeaderMap, Path, Problem, Request, RequestId, Response, State, Tx,
    Value, input, issue, json, parse_json, scope, uuid_param, write,
};
use sqlx::Row;

async fn load(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let row = sqlx::query_scalar(concat!(
        include_str!("review.sql"),
        " WHERE r.id=$1::text::uuid"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    parse_json(row)
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let r = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("reviewId", &key)?;
        let body = load(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(write::versioned(body))
    }
    .await;
    r.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn decide(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    decision(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn decision(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "design.review").await?;
    let key = uuid_param("reviewId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let status = match obj.get("decision").and_then(Value::as_str) {
        Some("approved") => "deviation_approved",
        Some("rejected") => "deviation_rejected",
        _ => {
            errors.push(issue(
                "decision",
                r#"Invalid option: expected one of "approved"|"rejected""#,
            ));
            ""
        }
    };
    let notes = input::text(obj.get("notes"), "notes", 1, 5000, &mut errors);
    input::check_keys(obj, &["decision", "notes"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row = sqlx::query(
        "SELECT brief_id::text,pull_request_id::text,version,status,requested_by::text
        FROM design_impl_reviews WHERE id=$1::text::uuid",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let version: i32 = row.try_get("version")?;
    if expected != i64::from(version) {
        return Err(Problem::PreconditionFailed(
            "The review changed since you loaded it. Reload and retry.",
            Some(version),
        ));
    }
    if row.try_get::<&str, _>("status")? != "re_review_required" {
        return Err(Problem::ResourceConflict(
            "This implementation review is not awaiting re-review.",
        ));
    }
    if row.try_get::<&str, _>("requested_by")? == ctx.user {
        return Err(Problem::ForbiddenDetail(
            "You requested this implementation review; another person must decide it.",
        ));
    }
    if !matches!(ctx.role.as_str(), "owner" | "admin") {
        let director:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM member_roles WHERE user_id=$1::text::uuid AND role='creative_director')")
            .bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
        if !director {
            return Err(Problem::ForbiddenDetail(
                "Deciding a design re-review needs the creative director role, or an owner or admin (DES-002).",
            ));
        }
    }
    let result=sqlx::query("UPDATE design_impl_reviews SET status=$1,decided_by=$2::text::uuid,decision_notes=$3,decided_at=clock_timestamp()
        WHERE id=$4::text::uuid AND version=$5").bind(status).bind(&ctx.user).bind(notes).bind(&key).bind(version).execute(&mut *ctx.tx).await?;
    if result.rows_affected() == 0 {
        return Err(Problem::PreconditionFailed(
            "The review changed. Reload.",
            None,
        ));
    }
    let brief: &str = row.try_get("brief_id")?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"design_impl_review",version:1}
        .record(&mut ctx.tx,&format!("design_impl_review.{status}"),"DesignImplReReviewed",
            json!({"briefId":brief,"pullRequestId":row.try_get::<&str,_>("pull_request_id")?,"notes":notes}),
            json!({"id":key,"briefId":brief,"status":status})).await?;
    let body = load(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(body))
}
