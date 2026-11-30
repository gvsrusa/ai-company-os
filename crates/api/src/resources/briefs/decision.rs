use super::*;
use crate::resources::{integration_input, valid_dto_uuid};

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    review(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn review(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "design.review").await?;
    let brief = uuid_param("briefId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let concept = integration_input::string("conceptId", obj.get("conceptId"), &mut errors);
    if concept.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("conceptId", "Invalid UUID"));
    }
    let decision = obj.get("decision").and_then(Value::as_str).unwrap_or("");
    if !matches!(decision, "approved" | "changes_requested") {
        errors.push(issue(
            "decision",
            r#"Invalid option: expected one of "approved"|"changes_requested""#,
        ));
    }
    let notes = input::text(obj.get("notes"), "notes", 1, 5000, &mut errors);
    input::check_keys(obj, &["conceptId", "decision", "notes"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let concept = concept.ok_or(Problem::Internal)?;
    let b = sqlx::query(
        "SELECT company_id::text,version,status,created_by::text FROM design_briefs
        WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&brief)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let version: i32 = b.try_get("version")?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The brief changed since you loaded it. Reload and retry.",
            Some(version),
        ));
    }
    if b.try_get::<&str, _>("status")? == "approved" {
        return Err(Problem::ResourceConflict(
            "This brief already has an approved design.",
        ));
    }
    let c=sqlx::query("SELECT c.author_id::text,c.author_type,c.render_status,
        (SELECT count(*) FROM design_concepts s WHERE s.brief_id=c.brief_id AND s.render_status='rendered') AS rendered,
        (SELECT coalesce(sum(r.a11y_critical+r.a11y_serious),0)::bigint FROM design_renders r WHERE r.concept_id=c.id) AS blocking
        FROM design_concepts c WHERE c.brief_id=$1::text::uuid AND c.id::text=$2")
        .bind(&brief).bind(concept).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::MissingDetail("That concept does not belong to this brief."))?;
    if decision == "approved" {
        if c.try_get::<i64, _>("rendered")? < 2 {
            return Err(Problem::ResourceConflict(
                "Approval needs at least two rendered concepts to compare (DES-007).",
            ));
        }
        if c.try_get::<&str, _>("render_status")? != "rendered" {
            return Err(Problem::ResourceConflict(
                "This concept has not been rendered yet.",
            ));
        }
        let blocking: i64 = c.try_get("blocking")?;
        if blocking > 0 {
            return Err(Problem::LifecycleConflict(format!(
                "This concept has {blocking} critical or serious accessibility findings. Fix them before approval (DES-004)."
            )));
        }
        if c.try_get::<&str, _>("author_type")? == "human"
            && c.try_get::<&str, _>("author_id")? == ctx.user
        {
            return Err(Problem::ForbiddenDetail(
                "You cannot approve a concept you authored. Ask another reviewer.",
            ));
        }
        if b.try_get::<&str, _>("created_by")? == ctx.user {
            return Err(Problem::ForbiddenDetail(
                "You cannot approve a design for a brief you wrote. Ask another reviewer.",
            ));
        }
        super::super::design_systems::require_approver(
            &mut ctx,
            "Approving a design needs the creative director role, or an owner or admin (DES-002).",
        )
        .await?;
    }
    let review:String=sqlx::query_scalar("INSERT INTO design_reviews(tenant_id,company_id,brief_id,concept_id,reviewer_id,decision,notes)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6,$7) RETURNING id::text")
        .bind(&ctx.tenant).bind(b.try_get::<&str,_>("company_id")?).bind(&brief).bind(concept).bind(&ctx.user).bind(decision).bind(notes).fetch_one(&mut *ctx.tx).await?;
    if decision == "approved" {
        sqlx::query("UPDATE design_briefs SET status='approved', approved_concept_id=$1::text::uuid WHERE id=$2::text::uuid")
            .bind(concept).bind(&brief).execute(&mut *ctx.tx).await?;
    }
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &brief,
        kind: "design_brief",
        version: 1,
    }
    .record(
        &mut ctx.tx,
        &format!("design_review.{decision}"),
        "DesignReviewed",
        json!({"conceptId":concept,"reviewId":review}),
        json!({"id":brief,"conceptId":concept,"reviewId":review}),
    )
    .await?;
    let entity = one(
        &mut ctx.tx,
        &review,
        concat!(include_str!("reviews.sql"), " WHERE r.id=$1::text::uuid"),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(entity)).into_response())
}
