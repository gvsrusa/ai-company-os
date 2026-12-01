use super::{evidence::Artifact, *};
use crate::resources::{integration_input, valid_dto_uuid};
use aicos_api_core::png;
use aicos_render::{Render, Token};
use std::collections::{HashMap, HashSet};

const DETAIL: &str = concat!(
    include_str!("../design_systems/review.sql"),
    " WHERE r.id=$1::text::uuid"
);

struct Baseline {
    artifact: String,
    bytes: Vec<u8>,
    blocking: HashSet<String>,
}

struct Plan {
    company: String,
    concept: String,
    head: String,
    version: Option<String>,
    threshold: f64,
    tokens: Vec<Token>,
    baseline: HashMap<String, Baseline>,
}

async fn check_head(tx: &mut Tx, pull: &str, head: &str) -> Result<(), Problem> {
    let rejected:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM design_impl_reviews WHERE pull_request_id=$1::text::uuid AND head_sha=$2 AND status='deviation_rejected')")
        .bind(pull).bind(head).fetch_one(&mut **tx).await?;
    if rejected {
        return Err(Problem::LifecycleConflict(format!(
            "The design deviation at this pull request head ({}) was rejected. Push a changed implementation and review the new head.",
            head.chars().take(7).collect::<String>()
        )));
    }
    Ok(())
}

fn blocking(impact: Option<&str>) -> bool {
    matches!(impact, Some("critical" | "serious"))
}

async fn plan(tx: &mut Tx, brief: &str, pull: &str) -> Result<Plan, Problem> {
    let row=sqlx::query("SELECT b.company_id::text,b.status,b.approved_concept_id::text,b.deviation_threshold,
        b.design_system_version_id::text,v.tokens::text FROM design_briefs b LEFT JOIN design_system_versions v ON v.id=b.design_system_version_id
        WHERE b.id=$1::text::uuid").bind(brief).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let company: String = row.try_get("company_id")?;
    let pr=sqlx::query("SELECT p.head_sha,t.design_brief_id::text FROM pull_requests p JOIN tasks t ON t.id=p.task_id
        WHERE p.id=$1::text::uuid AND p.company_id=$2::text::uuid").bind(pull).bind(&company).fetch_optional(&mut **tx).await?
        .ok_or(Problem::MissingDetail("That pull request was not found."))?;
    if pr.try_get::<Option<&str>, _>("design_brief_id")? != Some(brief) {
        return Err(Problem::ResourceConflict(
            "That pull request belongs to a task that does not implement this design brief.",
        ));
    }
    let no_design = Problem::ResourceConflict(
        "This brief has no approved design yet; there is nothing to compare with.",
    );
    if row.try_get::<&str, _>("status")? != "approved" {
        return Err(no_design);
    }
    let concept = row
        .try_get::<Option<String>, _>("approved_concept_id")?
        .ok_or(no_design)?;
    let head: String = pr.try_get("head_sha")?;
    check_head(tx, pull, &head).await?;
    let mut baseline = HashMap::new();
    for r in sqlx::query("SELECT r.viewport,r.screenshot_artifact_id::text,r.a11y_violations::text,a.bytes FROM design_renders r JOIN artifacts a ON a.id=r.screenshot_artifact_id WHERE r.concept_id=$1::text::uuid")
        .bind(&concept).fetch_all(&mut **tx).await? {
        let violations:Vec<Value>=serde_json::from_str(r.try_get("a11y_violations")?).map_err(|_|Problem::Internal)?;
        baseline.insert(r.try_get("viewport")?, Baseline{artifact:r.try_get("screenshot_artifact_id")?,bytes:r.try_get("bytes")?,
            blocking:violations.iter().filter(|v|blocking(v["impact"].as_str())).filter_map(|v|v["id"].as_str().map(str::to_owned)).collect()});
    }
    Ok(Plan {
        company,
        concept,
        head,
        version: row.try_get("design_system_version_id")?,
        threshold: row.try_get("deviation_threshold")?,
        tokens: evidence::tokens(row.try_get("tokens")?).map_err(|_| Problem::Internal)?,
        baseline,
    })
}

struct Comparison {
    view: Render,
    baseline: String,
    difference: png::Difference,
    deviation: f64,
    new_blocking: Vec<String>,
}

fn compare(plan: &Plan, views: Vec<Render>) -> anyhow::Result<Vec<Comparison>> {
    let mut comparisons = Vec::with_capacity(views.len());
    for view in views {
        let baseline = plan.baseline.get(view.viewport).ok_or_else(|| {
            anyhow::anyhow!(
                "the approved concept has no {} render to compare with",
                view.viewport
            )
        })?;
        let decode = |bytes: &[u8]| {
            png::decode(bytes)
                .map_err(|message| anyhow::anyhow!("unsupported or corrupt PNG: {message}"))
        };
        let difference = png::compare(&decode(&view.png)?, &decode(&baseline.bytes)?, 8.0);
        let deviation = f64::from(difference.differing_pixels) / f64::from(difference.total_pixels);
        let new_blocking = view
            .violations
            .iter()
            .filter(|v| blocking(v.impact.as_deref()) && !baseline.blocking.contains(&v.id))
            .map(|v| v.id.clone())
            .collect();
        comparisons.push(Comparison {
            view,
            baseline: baseline.artifact.clone(),
            difference,
            deviation,
            new_blocking,
        });
    }
    Ok(comparisons)
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "design.write").await?;
    let brief = uuid_param("briefId", key)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let pull = integration_input::string("pullRequestId", obj.get("pullRequestId"), &mut errors);
    if pull.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("pullRequestId", "Invalid UUID"));
    }
    let html = evidence::html(obj, &mut errors);
    input::check_keys(obj, &["pullRequestId", "html"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let pull = pull.ok_or(Problem::Internal)?;
    let html = html.ok_or(Problem::Internal)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &json!({"pullRequestId":pull,"html":html}),
    )?;
    if let Some((status, body)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return write::response(status, body);
    }
    let plan = plan(&mut ctx.tx, &brief, pull).await?;
    ctx.tx.commit().await?;
    let retired = evidence::retired_browsers(app).await?;
    let comparison = match app.renderer.render(html, &plan.tokens, &retired).await {
        Ok(views) => tokio::task::spawn_blocking(move || {
            let comparison = compare(&plan, views);
            (plan, comparison)
        })
        .await
        .map_err(|_| Problem::Internal)?,
        Err(e) => (plan, Err(e)),
    };
    let (plan, result) = comparison;
    let mut tx = evidence::transaction(app, &ctx.user, &ctx.tenant).await?;
    if let Some((status, body)) = idem.replay(&mut tx).await? {
        tx.commit().await?;
        return write::response(status, body);
    }

    let still_approved=sqlx::query("SELECT 1 FROM design_briefs WHERE id=$1::text::uuid AND status='approved' AND approved_concept_id=$2::text::uuid FOR SHARE")
        .bind(&brief).bind(&plan.concept).fetch_optional(&mut *tx).await?.is_some();
    if !still_approved {
        return Err(Problem::ResourceConflict(
            "The approved design changed while the page was rendered. Submit the review again.",
        ));
    }
    let current_head = sqlx::query(
        "SELECT 1 FROM pull_requests WHERE id=$1::text::uuid AND head_sha=$2 FOR SHARE",
    )
    .bind(pull)
    .bind(&plan.head)
    .fetch_optional(&mut *tx)
    .await?
    .is_some();
    if !current_head {
        return Err(Problem::ResourceConflict(
            "The pull request moved to a new head while the page was rendered. Submit the review again.",
        ));
    }
    check_head(&mut tx, pull, &plan.head).await?;
    let (failure, comparisons) = match result {
        Ok(views) => (None, views),
        Err(e) => {
            let reason = format!("The implemented page could not be rendered and compared: {e}");
            let compact = reason
                .split(input::js_whitespace)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            (
                Some(String::from_utf16_lossy(
                    &compact.encode_utf16().take(500).collect::<Vec<_>>(),
                )),
                Vec::new(),
            )
        }
    };
    let renderer = match comparisons.first() {
        Some(c) => format!("{}+chromium-{}", *evidence::RENDERER_ID, c.view.browser),
        None => evidence::RENDERER_ID.clone(),
    };
    let deviation = comparisons.iter().map(|v| v.deviation).reduce(f64::max);
    let new_blocking = failure.is_none().then(|| {
        comparisons
            .iter()
            .map(|v| v.new_blocking.len() as i32)
            .sum::<i32>()
    });
    let status = match (deviation, new_blocking) {
        (Some(d), Some(n)) if d > plan.threshold || n > 0 => "re_review_required",
        (Some(_), Some(_)) => "passed",
        _ => "render_failed",
    };
    let artifact = evidence::artifact(
        &mut tx,
        &ctx.tenant,
        &plan.company,
        Artifact::Html,
        html.as_bytes(),
    )
    .await?;
    let review:String=sqlx::query_scalar("INSERT INTO design_impl_reviews
        (tenant_id,company_id,brief_id,concept_id,pull_request_id,html_artifact_id,design_system_version_id,head_sha,status,deviation_score,threshold,new_blocking_a11y,failure_reason,renderer,requested_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7::text::uuid,$8,$9,$10,$11,$12,$13,$14,$15::text::uuid)
        RETURNING id::text").bind(&ctx.tenant).bind(&plan.company).bind(&brief).bind(&plan.concept).bind(pull).bind(artifact).bind(&plan.version)
        .bind(&plan.head).bind(status).bind(deviation).bind(plan.threshold).bind(new_blocking).bind(failure).bind(&renderer).bind(&ctx.user).fetch_one(&mut *tx).await?;
    for c in comparisons {
        let v = c.view;
        let shot = evidence::artifact(
            &mut tx,
            &ctx.tenant,
            &plan.company,
            Artifact::Screenshot,
            &v.png,
        )
        .await?;
        sqlx::query("INSERT INTO design_impl_renders
            (tenant_id,company_id,review_id,viewport,width,height,screenshot_artifact_id,concept_screenshot_artifact_id,deviation,differing_pixels,total_pixels,a11y_critical,a11y_serious,a11y_violations,new_blocking)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid,$8::text::uuid,$9,$10,$11,$12,$13,$14::text::jsonb,$15::text::jsonb)")
            .bind(&ctx.tenant).bind(&plan.company).bind(&review).bind(v.viewport).bind(v.width as i32).bind(v.height as i32).bind(shot).bind(c.baseline)
            .bind(c.deviation).bind(c.difference.differing_pixels as i32).bind(c.difference.total_pixels as i32).bind(v.critical as i32).bind(v.serious as i32)
            .bind(json!(v.violations).to_string()).bind(json!(c.new_blocking).to_string()).execute(&mut *tx).await?;
    }
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&review,kind:"design_impl_review",version:1}.record(&mut tx,&format!("design_impl_review.{status}"),"DesignImplReviewed",
        json!({"briefId":brief,"conceptId":plan.concept,"pullRequestId":pull,"deviationScore":deviation,"threshold":plan.threshold,"newBlockingA11y":new_blocking}),
        json!({"id":review,"briefId":brief,"pullRequestId":pull,"status":status})).await?;
    let entity = one(&mut tx, &review, DETAIL).await?;
    idem.store(&mut tx, &entity).await?;
    tx.commit().await?;
    write::response(StatusCode::CREATED, entity)
}
