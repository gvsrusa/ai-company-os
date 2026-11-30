use super::*;
use crate::tenants::type_name;

const ENVIRONMENTS: &[&str] = &["development", "staging", "production"];

fn uuid<'a>(v: Option<&'a Value>, field: &str, issues: &mut Vec<Value>) -> Option<&'a str> {
    let s = integration_input::string(field, v, issues);
    if s.is_some_and(|s| !valid_dto_uuid(s)) {
        issues.push(issue(field, "Invalid UUID"));
    }
    s
}
fn evidence(raw: Option<&Value>, migrated: bool, issues: &mut Vec<Value>) -> Value {
    let Some(e) = raw.and_then(Value::as_object) else {
        issues.push(issue(
            "evidence",
            &format!(
                "Invalid input: expected object, received {}",
                type_name(raw)
            ),
        ));
        return Value::Null;
    };
    input::choice(
        "evidence.environment",
        e.get("environment"),
        ENVIRONMENTS,
        issues,
    );
    let origin = input::text(e.get("origin"), "evidence.origin", 1, 200, issues);
    let uri = integration_input::string("evidence.artifactUri", e.get("artifactUri"), issues)
        .map(|s| s.trim_matches(input::js_whitespace));
    if let Some(s) = uri {
        if s.encode_utf16().count() > 500 {
            issues.push(issue(
                "evidence.artifactUri",
                "Too big: expected string to have <=500 characters",
            ));
        }
        if !s
            .strip_prefix("http://")
            .or_else(|| s.strip_prefix("https://"))
            .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(input::js_whitespace))
        {
            issues.push(issue("evidence.artifactUri", "must be an http(s) URL"));
        }
    }
    if let Some(v) = e.get("contentSha256").filter(|v| !v.is_null())
        && let Some(s) = integration_input::string("evidence.contentSha256", Some(v), issues)
        && !s.strip_prefix("sha256:").is_some_and(|h| {
            h.len() == 64
                && h.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    {
        issues.push(issue(
            "evidence.contentSha256",
            "Invalid string: must match pattern /^sha256:[0-9a-f]{64}$/",
        ));
    }
    if let Some(v) = e.get("summary")
        && !v.is_object()
    {
        issues.push(issue(
            "evidence.summary",
            &format!(
                "Invalid input: expected record, received {}",
                type_name(Some(v))
            ),
        ));
    }
    let mut keys = vec![
        "environment",
        "origin",
        "artifactUri",
        "contentSha256",
        "summary",
    ];
    if migrated {
        keys.push("result");
        input::choice(
            "evidence.result",
            e.get("result"),
            &["passed", "failed"],
            issues,
        );
    }
    let mut extra = vec![];
    input::check_keys(e, &keys, &mut extra);
    for mut item in extra {
        item["path"] = json!("evidence");
        issues.push(item);
    }
    json!({"origin":origin,"artifactUri":uri,"contentSha256":e.get("contentSha256"),"environment":e.get("environment"),"result":e.get("result"),"summary":e.get("summary").cloned().unwrap_or_else(||json!({}))})
}
struct Input {
    migrated: bool,
    consumer: String,
    environment: String,
    replacement: Option<String>,
    reason: String,
    evidence: Value,
}
fn fields(req: &Request) -> Result<Input, Problem> {
    let obj = input::object(req)?;
    let migrated = match obj.get("outcome").and_then(Value::as_str) {
        Some("migrated") => true,
        Some("removed") => false,
        _ => {
            return Err(input::invalid(vec![issue(
                "outcome",
                "Invalid discriminator value. Expected 'migrated' | 'removed'",
            )]));
        }
    };
    let mut errors = vec![];
    let consumer = uuid(
        obj.get("consumerApplicationId"),
        "consumerApplicationId",
        &mut errors,
    );
    input::choice(
        "environment",
        obj.get("environment"),
        ENVIRONMENTS,
        &mut errors,
    );
    let mut keys = vec![
        "outcome",
        "consumerApplicationId",
        "environment",
        "reason",
        "evidence",
    ];
    let replacement = if migrated {
        keys.push("replacementVersionId");
        uuid(
            obj.get("replacementVersionId"),
            "replacementVersionId",
            &mut errors,
        )
    } else {
        None
    };
    let reason = input::text(obj.get("reason"), "reason", 1, 2000, &mut errors);
    let evidence = evidence(obj.get("evidence"), migrated, &mut errors);
    input::check_keys(obj, &keys, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Input {
        migrated,
        consumer: consumer.ok_or(Problem::Internal)?.to_owned(),
        environment: obj["environment"]
            .as_str()
            .ok_or(Problem::Internal)?
            .to_owned(),
        replacement: replacement.map(String::from),
        reason: reason.ok_or(Problem::Internal)?.to_owned(),
        evidence,
    })
}

pub(super) async fn handler(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    complete(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn invalid(field: &str, message: &str, detail: String) -> Problem {
    Problem::ValidationDetail(detail, json!([issue(field, message)]))
}

async fn complete(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("migrationId", key)?;
    let expected = write::expected(req.headers())?;
    let data = fields(&req)?;
    // Retirement takes an exclusive lock on the old version before counting remaining consumers.
    let old=sqlx::query("SELECT v.id::text,v.interface_id::text,v.lifecycle,i.name FROM consumer_migrations m
        JOIN interface_versions v ON v.id=m.interface_version_id JOIN interfaces i ON i.id=v.interface_id WHERE m.id=$1::text::uuid FOR SHARE OF v")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    let m=sqlx::query("SELECT m.version,m.status,m.company_id::text,m.edge_id::text,m.consumer_application_id::text,e.environment,
            a.name,t.state,t.title FROM consumer_migrations m JOIN tasks t ON t.id=m.migration_task_id
            JOIN dependency_edges e ON e.id=m.edge_id JOIN applications a ON a.id=m.consumer_application_id WHERE m.id=$1::text::uuid FOR UPDATE OF m")
        .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
    precondition(m.try_get("version")?, expected)?;
    open_migration(old.try_get("lifecycle")?, m.try_get("status")?)?;
    let consumer: &str = m.try_get("name")?;
    let env: &str = m.try_get("environment")?;
    let user_app: &str = m.try_get("consumer_application_id")?;
    if data.consumer != user_app {
        return Err(invalid(
            "consumerApplicationId",
            "not this migration’s consumer",
            format!("This migration is for {consumer}, not the consumer named."),
        ));
    }
    if data.environment != env {
        return Err(invalid(
            "environment",
            &format!("must be {env}"),
            format!(
                "This migration is for {consumer} in {env}, not {}.",
                data.environment
            ),
        ));
    }
    let evidence_env = data.evidence["environment"]
        .as_str()
        .ok_or(Problem::Internal)?;
    if evidence_env != env {
        return Err(invalid(
            "evidence.environment",
            &format!("must be {env}, where the dependency being retired is"),
            format!(
                "The evidence was taken in {evidence_env}; the dependency being retired is in {env}."
            ),
        ));
    }
    let state: &str = m.try_get("state")?;
    if state != "accepted" && (data.migrated || state != "cancelled") {
        let required = if data.migrated {
            "accepted"
        } else {
            "accepted or cancelled"
        };
        return Err(Problem::LifecycleConflict(format!(
            "The migration task \"{}\" must be {required} first (it is {}).",
            m.try_get::<&str, _>("title")?,
            state.replace('_', " ")
        )));
    }
    let old_id: &str = old.try_get("id")?;
    let edge: &str = m.try_get("edge_id")?;
    let interface: &str = old.try_get("name")?;
    let iface_id: &str = old.try_get("interface_id")?;
    let replacement = if let Some(dest) = data.replacement.as_deref() {
        let (semver,life):(String,String)=sqlx::query_as("SELECT semantic_version,lifecycle FROM interface_versions WHERE id=$1::text::uuid AND interface_id=$2::text::uuid AND id<>$3::text::uuid FOR SHARE")
            .bind(dest).bind(iface_id).bind(old_id).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||invalid("replacementVersionId","not another version of this interface",format!("The replacement must be another version of {interface}.")))?;
        if life != "active" {
            return Err(Problem::LifecycleConflict(format!(
                "{interface} {semver} is {life}; migrate onto an active version."
            )));
        }
        let replacement_edge:String=sqlx::query_scalar("SELECT id::text FROM dependency_edges WHERE consumer_application_id=$1::text::uuid AND interface_version_id=$2::text::uuid AND environment=$3 AND retired_at IS NULL AND provenance<>'inferred_candidate' ORDER BY created_at,id LIMIT 1 FOR SHARE")
            .bind(user_app).bind(dest).bind(env).fetch_optional(&mut *ctx.tx).await?.ok_or_else(||Problem::LifecycleConflict(format!("{consumer} does not depend on {interface} {semver} in {env}. Record that dependency first.")))?;
        if data.evidence["result"] != "passed" {
            return Err(Problem::ResourceConflict(
                "Consumer tests failed against the replacement; a migration completes on passing tests only.",
            ));
        }
        Some(replacement_edge)
    } else {
        let pins:Vec<String>=sqlx::query_scalar("SELECT v.semantic_version FROM dependency_edges e JOIN interface_versions v ON v.id=e.interface_version_id
            WHERE e.consumer_application_id=$1::text::uuid AND e.environment=$2 AND v.interface_id=$3::text::uuid AND e.id<>$4::text::uuid AND e.retired_at IS NULL AND e.provenance<>'inferred_candidate' ORDER BY v.semantic_version")
            .bind(user_app).bind(env).bind(iface_id).bind(edge).fetch_all(&mut *ctx.tx).await?;
        if !pins.is_empty() {
            return Err(Problem::LifecycleConflict(format!(
                "{consumer} still depends on {interface} {} in {env}; complete it as migrated instead.",
                pins.join(", ")
            )));
        }
        None
    };
    let outcome = if data.migrated { "migrated" } else { "removed" };
    let mut summary = data.evidence["summary"].clone();
    summary["outcome"] = json!(outcome);
    summary["environment"] = json!(env);
    summary["consumerApplicationId"] = json!(user_app);
    summary["interfaceVersionId"] = json!(old_id);
    if data.migrated {
        summary["result"] = data.evidence["result"].clone();
        summary["replacementVersionId"] = json!(data.replacement);
    }
    let company: &str = m.try_get("company_id")?;
    let evidence_id:String=sqlx::query_scalar("INSERT INTO evidence_records(tenant_id,company_id,subject_type,subject_id,evidence_type,origin,artifact_uri,content_sha256,summary,verifier_id)
        VALUES($1::text::uuid,$2::text::uuid,'dependency_edge',$3::text::uuid,$4,$5,$6,$7,$8::text::jsonb,$9::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(edge).bind(if data.migrated{"consumer_test"}else{"verification"})
        .bind(data.evidence["origin"].as_str()).bind(data.evidence["artifactUri"].as_str()).bind(data.evidence["contentSha256"].as_str()).bind(summary.to_string()).bind(&ctx.user).fetch_one(&mut *ctx.tx).await?;
    sqlx::query("INSERT INTO consumer_migration_completions(tenant_id,company_id,consumer_migration_id,interface_version_id,retired_edge_id,consumer_application_id,environment,outcome,replacement_version_id,replacement_edge_id,evidence_id,reason,completed_by)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8,$9::text::uuid,$10::text::uuid,$11::text::uuid,$12,$13::text::uuid)")
        .bind(&ctx.tenant).bind(company).bind(&key).bind(old_id).bind(edge).bind(user_app).bind(env).bind(outcome).bind(&data.replacement).bind(&replacement).bind(&evidence_id).bind(&data.reason).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    let (version,at):(i32,chrono::DateTime<chrono::Utc>)=sqlx::query_as("UPDATE consumer_migrations SET status=$2,status_reason=$3,migrated_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=$1::text::uuid RETURNING version,migrated_at")
        .bind(&key).bind(outcome).bind(&data.reason).fetch_one(&mut *ctx.tx).await?;
    sqlx::query(
        "UPDATE dependency_edges SET retired_at=$2 WHERE id=$1::text::uuid AND retired_at IS NULL",
    )
    .bind(edge)
    .bind(at)
    .execute(&mut *ctx.tx)
    .await?;
    audit(&mut ctx,id,"consumer_migration",&key,&format!("consumer_migration.{outcome}"),"ConsumerMigrationCompleted",
        json!({"interfaceVersionId":old_id,"consumerApplicationId":user_app,"environment":env,"retiredEdgeId":edge,"replacementVersionId":data.replacement,
        "replacementEdgeId":replacement,"evidenceId":evidence_id,"reason":data.reason})).await?;
    let dto = view(&mut ctx.tx, old_id, VERSION).await?;
    ctx.tx.commit().await?;
    Ok(tag(dto, &json!(version)))
}
