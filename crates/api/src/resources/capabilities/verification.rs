use super::*;
use crate::tenants::{issue, type_name};

struct TestEvidence {
    origin: String,
    uri: Option<String>,
    digest: Option<String>,
    summary: Value,
}
struct Verification {
    passed: bool,
    reason: String,
    evidence: TestEvidence,
}

fn fields(req: &Request) -> Result<Verification, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    input::choice(
        "result",
        obj.get("result"),
        &["passed", "failed"],
        &mut errors,
    );
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let evidence = obj.get("evidence").and_then(Value::as_object).map(|e| {
        let origin = input::text(e.get("origin"), "evidence.origin", 1, 200, &mut errors);
        let uri = e
            .get("artifactUri")
            .filter(|v| !v.is_null())
            .and_then(|v| integration_input::string("evidence.artifactUri", Some(v), &mut errors));
        if uri.is_some_and(|s| s.encode_utf16().count() > 500) {
            errors.push(issue(
                "evidence.artifactUri",
                "Too big: expected string to have <=500 characters",
            ));
        }
        let digest = e
            .get("contentSha256")
            .filter(|v| !v.is_null())
            .and_then(|v| {
                integration_input::string("evidence.contentSha256", Some(v), &mut errors)
            });
        if digest.is_some_and(|s| !input::content_digest(s)) {
            errors.push(issue(
                "evidence.contentSha256",
                "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
            ));
        }
        let mut summary = json!({"result":obj.get("result")});
        if let Some(v) = e.get("summary") {
            if let Some(fields) = v.as_object() {
                for (k, v) in fields {
                    summary[k] = v.clone();
                }
            } else {
                errors.push(issue(
                    "evidence.summary",
                    &format!(
                        "Invalid input: expected record, received {}",
                        type_name(Some(v))
                    ),
                ));
            }
        }
        let mut extra = vec![];
        input::check_keys(
            e,
            &["origin", "artifactUri", "contentSha256", "summary"],
            &mut extra,
        );
        for mut err in extra {
            err["path"] = json!("evidence");
            errors.push(err);
        }
        TestEvidence {
            origin: origin.unwrap_or_default().to_owned(),
            uri: uri.map(str::to_owned),
            digest: digest.map(str::to_owned),
            summary,
        }
    });
    if evidence.is_none() {
        errors.push(issue(
            "evidence",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(obj.get("evidence"))
            ),
        ));
    }
    input::check_keys(obj, &["result", "reason", "evidence"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Verification {
        passed: obj.get("result").and_then(Value::as_str) == Some("passed"),
        reason: reason.ok_or(Problem::Internal)?.to_owned(),
        evidence: evidence.ok_or(Problem::Internal)?,
    })
}
pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    verify(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}

async fn verify(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let input = fields(&req)?;
    let row=sqlx::query("SELECT r.company_id::text,r.state,r.version,r.requested_by::text,
        EXISTS(SELECT 1 FROM capability_decisions d WHERE d.request_id=r.id AND d.actor_id=$2::text::uuid
            AND d.kind IN ('triage','needs_clarification','accepted','rejected','alternative_proposed','provider_started',
            'provider_review','provider_rework','published','scheduled','consolidated','consolidation_released','delivery_not_applicable')) AS provider
        FROM capability_requests r WHERE r.id=$1::text::uuid FOR UPDATE")
        .bind(&key).bind(&ctx.user).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let mut version: i32 = row.try_get("version")?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    let state: &str = row.try_get("state")?;
    if !matches!(state, "published" | "consumer_integration") {
        return Err(Problem::LifecycleConflict(format!(
            "Consumer verification needs a published capability (this request is {}).",
            state.replacen('_', " ", 1)
        )));
    }
    if row.try_get::<&str, _>("requested_by")? != ctx.user && row.try_get::<bool, _>("provider")? {
        return Err(Problem::ForbiddenDetail(
            "People who acted for the provider cannot verify the consumer side.",
        ));
    }
    let company: &str = row.try_get("company_id")?;
    let e = input.evidence;
    let evidence:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,content_sha256,summary,verifier_id)
        VALUES ($1::text::uuid,$2::text::uuid,'capability_request',$3::text::uuid,'consumer_test',$4,$5,$6,$7::text::jsonb,$8::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&key).bind(e.origin).bind(e.uri).bind(e.digest).bind(e.summary.to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    let change = super::Decision {
        delivered: None,
        company,
        request: &key,
        evidence: Some(&evidence),
        provider_task: None,
        action: None,
        alternative: None,
    };
    if state == "published" {
        version = change
            .apply(
                &mut ctx,
                id,
                version,
                StateChange {
                    from: "published",
                    to: "consumer_integration",
                    kind: "consumer_integration",
                    reason: "consumer integration under verification",
                },
            )
            .await?;
    }
    let (to, kind) = if input.passed {
        ("verified_closed", "verified_closed")
    } else {
        ("published", "consumer_failed")
    };
    change
        .apply(
            &mut ctx,
            id,
            version,
            StateChange {
                from: "consumer_integration",
                to,
                kind,
                reason: &input.reason,
            },
        )
        .await?;
    let dto = requests(&mut ctx.tx, None, Some(&key))
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}
