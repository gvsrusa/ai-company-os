use super::{
    evidence::{self, Artifact},
    *,
};
use crate::resources::TenantScope;

const DETAIL: &str = concat!(include_str!("concepts.sql"), " WHERE c.id=$1::text::uuid");
const APPROVED: &str = "This brief already has an approved design.";

pub(super) async fn submit(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|error| error.response(&id))
}

async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "design.write").await?;
    let brief = uuid_param("briefId", key)?;
    let body = input::object(&req)?;
    let mut errors = Vec::new();
    let title = input::text(body.get("title"), "title", 1, 200, &mut errors);
    let rationale = input::text(body.get("rationale"), "rationale", 1, 5000, &mut errors);
    let html = evidence::html(body, &mut errors);
    input::check_keys(body, &["title", "rationale", "html"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (company, status): (String, String) = sqlx::query_as(
        "SELECT company_id::text,status FROM design_briefs WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&brief)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if status == "approved" {
        return Err(Problem::ResourceConflict(APPROVED));
    }
    let allowed:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM member_roles WHERE user_id=$1::text::uuid AND role IN ('product_designer','creative_director'))")
            .bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    if !allowed {
        return Err(Problem::ForbiddenDetail(
            "Submitting a design concept needs the product designer or creative director role (DES-002). An owner or admin can assign it.",
        ));
    }
    let artifact = evidence::artifact(
        &mut ctx.tx,
        &ctx.tenant,
        &company,
        Artifact::Html,
        html.ok_or(Problem::Internal)?.as_bytes(),
    )
    .await?;
    let key:String=sqlx::query_scalar("INSERT INTO design_concepts
            (tenant_id,company_id,brief_id,title,rationale,prototype_artifact_id,author_type,author_id)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,'human',$7::text::uuid) RETURNING id::text")
            .bind(&ctx.tenant).bind(&company).bind(&brief).bind(title).bind(rationale).bind(artifact).bind(&ctx.user)
            .fetch_one(&mut *ctx.tx).await?;
    let change = Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: "design_concept",
        version: 1,
    };
    change
        .record(
            &mut ctx.tx,
            "design_concept.submitted",
            "DesignConceptSubmitted",
            json!({"briefId":brief,"title":title}),
            json!({"id":key,"briefId":brief,"title":title}),
        )
        .await?;
    ctx.tx.commit().await?;
    ctx.tx = evidence::transaction(app, &ctx.user, &ctx.tenant).await?;
    let concept = render_pending(app, id, ctx, &key).await?;
    Ok::<_, Problem>((StatusCode::CREATED, Entity(concept)).into_response())
}

pub(super) async fn render(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let ctx = scope(&app, &headers, None, "design.write").await?;
        let key = uuid_param("conceptId", &key)?;
        Ok::<_, Problem>(Entity(render_pending(&app, &id, ctx, &key).await?).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

async fn render_pending(
    app: &App,
    id: &RequestId,
    mut ctx: TenantScope,
    key: &str,
) -> Result<Value, Problem> {
    let row=sqlx::query("SELECT c.company_id::text,c.render_status,a.bytes,b.design_system_version_id::text,v.tokens::text
        FROM design_concepts c JOIN artifacts a ON a.id=c.prototype_artifact_id JOIN design_briefs b ON b.id=c.brief_id
        LEFT JOIN design_system_versions v ON v.id=b.design_system_version_id WHERE c.id=$1::text::uuid")
        .bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    if row.try_get::<&str, _>("render_status")? != "pending" {
        let body = one(&mut ctx.tx, key, DETAIL).await?;
        ctx.tx.commit().await?;
        return Ok(body);
    }
    let company: &str = row.try_get("company_id")?;
    let system: Option<&str> = row.try_get("design_system_version_id")?;
    let html = String::from_utf8_lossy(row.try_get("bytes")?);
    let tokens = evidence::tokens(row.try_get("tokens")?);
    ctx.tx.commit().await?;
    let result = match tokens {
        Ok(tokens) => {
            let retired = evidence::retired_browsers(app).await?;
            app.renderer.render(&html, &tokens, &retired).await
        }
        Err(e) => Err(e),
    };
    let mut tx = evidence::transaction(app, &ctx.user, &ctx.tenant).await?;
    let status: String = sqlx::query_scalar(
        "SELECT render_status FROM design_concepts WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(key)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Problem::Missing)?;
    if status == "pending" {
        let Ok(views) = result else {
            sqlx::query(
                "UPDATE design_concepts SET render_status='failed' WHERE id=$1::text::uuid",
            )
            .bind(key)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            return Err(Problem::ValidationDetail(
                "The prototype could not be rendered. Check that it is a complete HTML document."
                    .into(),
                json!([issue("html", "render failed")]),
            ));
        };
        let renderer = evidence::renderer_id(&views);
        for v in &views {
            let artifact =
                evidence::artifact(&mut tx, &ctx.tenant, company, Artifact::Screenshot, &v.png)
                    .await?;
            sqlx::query("INSERT INTO design_renders
                (tenant_id,company_id,concept_id,viewport,width,height,screenshot_artifact_id,a11y_critical,a11y_serious,a11y_violations,renderer,design_system_version_id)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid,$8,$9,$10::text::jsonb,$11,$12::text::uuid)")
                .bind(&ctx.tenant).bind(company).bind(key).bind(v.viewport).bind(v.width as i32).bind(v.height as i32)
                .bind(artifact).bind(v.critical as i32).bind(v.serious as i32).bind(json!(v.violations).to_string())
                .bind(&renderer).bind(system).execute(&mut *tx).await?;
        }
        sqlx::query("UPDATE design_concepts SET render_status='rendered' WHERE id=$1::text::uuid")
            .bind(key)
            .execute(&mut *tx)
            .await?;
        let metadata = json!({"viewports":views.iter().map(|v|v.viewport).collect::<Vec<_>>(),
            "critical":views.iter().map(|v|v.critical).sum::<u32>(),"serious":views.iter().map(|v|v.serious).sum::<u32>()});
        let mut payload = metadata.clone();
        payload["id"] = json!(key);
        Change {
            tenant: &ctx.tenant,
            user: &ctx.user,
            id,
            key,
            kind: "design_concept",
            version: 1,
        }
        .record(
            &mut tx,
            "design_concept.rendered",
            "DesignConceptRendered",
            metadata,
            payload,
        )
        .await?;
    }
    let body = one(&mut tx, key, DETAIL).await?;
    tx.commit().await?;
    Ok(body)
}
