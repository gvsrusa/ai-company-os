use super::*;
use crate::resources::{integration_input, valid_dto_uuid};

pub(super) async fn close(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    close_signal(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn locked(tx: &mut Tx, key: &str, expected: i64) -> Result<Value, Problem> {
    let raw: String = sqlx::query_scalar(concat!(
        include_str!("signals.sql"),
        " WHERE s.id=$1::text::uuid FOR UPDATE OF s"
    ))
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(Problem::Missing)?;
    let signal = parse(&raw)?;
    if signal["version"].as_i64() != Some(expected) {
        return Err(STALE);
    }
    Ok(signal)
}

async fn close_signal(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("signalId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let resolution = input::text(obj.get("resolution"), "resolution", 1, 2000, &mut errors);
    let change = obj
        .get("changeRecordId")
        .and_then(|v| integration_input::string("changeRecordId", Some(v), &mut errors));
    if change.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("changeRecordId", "Invalid UUID"));
    }
    input::check_keys(obj, &["resolution", "changeRecordId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let signal = locked(&mut ctx.tx, &key, expected).await?;
    if signal["status"] != "open" {
        return Err(Problem::ResourceConflict("This signal is already closed."));
    }
    if let Some(change) = change {
        let (status,verified):(String,bool)=sqlx::query_as("SELECT c.status, EXISTS(SELECT 1 FROM evidence_records e WHERE e.subject_type='change_record' AND e.subject_id=c.id)
            FROM change_records c WHERE c.id=$1::text::uuid AND c.signal_id=$2::text::uuid AND c.task_id=$3::text::uuid FOR SHARE OF c")
            .bind(change).bind(&key).bind(signal["taskId"].as_str()).fetch_optional(&mut *ctx.tx).await?
            .ok_or(Problem::ResourceConflict("The change record does not remediate this signal through its remediation task."))?;
        if status != "verified" {
            return Err(Problem::LifecycleConflict(format!(
                "The change record is {status}; only a verified change closes a signal."
            )));
        }
        if !verified {
            return Err(Problem::ResourceConflict(
                "The change record has no verification evidence.",
            ));
        }
    } else if signal["kind"] == "incident" {
        return Err(Problem::ResourceConflict(
            "An incident closes only with a verified change record that has evidence.",
        ));
    }
    let version:i32=sqlx::query_scalar("UPDATE signals SET status='closed',closed_at=date_trunc('milliseconds',clock_timestamp()),closed_by=$2::text::uuid,resolution=$3,closing_change_record_id=$4::text::uuid WHERE id=$1::text::uuid RETURNING version")
        .bind(&key).bind(&ctx.user).bind(resolution).bind(change).fetch_one(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        "signal",
        &key,
        version,
        ("signal.closed", "SignalClosed"),
        json!({"kind":signal["kind"],"changeRecordId":change}),
    )
    .await?;
    let dto = records::signal_dto(&mut ctx.tx, &key).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

pub(super) async fn triage(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    assign(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn assign(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "signal.write").await?;
    let key = uuid_param("signalId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let application =
        integration_input::string("applicationId", obj.get("applicationId"), &mut errors);
    if application.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("applicationId", "Invalid UUID"));
    }
    input::check_keys(obj, &["applicationId"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let signal = locked(&mut ctx.tx, &key, expected).await?;
    if signal["status"] != "open" {
        return Err(Problem::ResourceConflict(
            "Only an open signal can be triaged.",
        ));
    }
    if !signal["applicationId"].is_null() {
        return Err(Problem::ResourceConflict(
            "This signal already names its application.",
        ));
    }
    let application = ensure_application(
        &mut ctx.tx,
        db_field(&signal, "companyId")?,
        application.ok_or(Problem::Internal)?,
    )
    .await?;
    let version:i32=sqlx::query_scalar("UPDATE signals SET application_id=$2::text::uuid WHERE id=$1::text::uuid RETURNING version")
        .bind(&key).bind(&application).fetch_one(&mut *ctx.tx).await?;
    audit(
        &mut ctx,
        id,
        "signal",
        &key,
        version,
        ("signal.triaged", "SignalTriaged"),
        json!({"applicationId":application}),
    )
    .await?;
    let updated = records::signal_dto(&mut ctx.tx, &key).await?;
    let (dto, _) = link_task(&mut ctx, id, updated).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(dto))
}

pub(super) async fn ensure_application(
    tx: &mut Tx,
    company: &str,
    application: &str,
) -> Result<String, Problem> {
    sqlx::query_scalar(
        "SELECT id::text FROM applications WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
    )
    .bind(application)
    .bind(company)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| {
        Problem::InvalidInput(
            "applicationId is not an application here.",
            json!([issue("applicationId", "not found in this company")]),
        )
    })
}

fn db_field<'a>(signal: &'a Value, name: &str) -> Result<&'a str, Problem> {
    signal[name].as_str().ok_or(Problem::Internal)
}

// Link only from a locked or newly inserted signal. Reporter-controlled text stays on the signal.
pub(super) async fn link_task(
    ctx: &mut TenantScope,
    id: &RequestId,
    signal: Value,
) -> Result<(Value, Option<&'static str>), Problem> {
    if !signal["taskId"].is_null() {
        return Ok((signal, None));
    }
    let company = db_field(&signal, "companyId")?;
    let severity = db_field(&signal, "severity")?;
    let meets:bool=sqlx::query_scalar("SELECT array_position(levels,$2::text)<=array_position(levels,COALESCE((SELECT severity_threshold FROM operations_settings WHERE company_id=$1::text::uuid),'high')) FROM (VALUES (ARRAY['critical','high','medium','low','info'])) severity(levels)")
        .bind(company).bind(severity).fetch_one(&mut *ctx.tx).await?;
    if !meets {
        return Ok((signal, Some("below_threshold")));
    }
    let Some(application) = signal["applicationId"].as_str() else {
        return Ok((signal, Some("no_application")));
    };
    let (project, name): (String, String) = sqlx::query_as(
        "SELECT owning_project_id::text,name FROM applications WHERE id=$1::text::uuid",
    )
    .bind(application)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let kind = match db_field(&signal, "kind")? {
        "test_failure" => "test failure",
        k => k,
    };
    let key = db_field(&signal, "id")?;
    let received = db_field(&signal, "receivedAt")?;
    let title = format!("Remediate {severity} {kind} in {name}");
    let title = String::from_utf16_lossy(&title.encode_utf16().take(300).collect::<Vec<_>>());
    let description = format!(
        "Created from signal {key} ({kind}, severity {severity}, received {received}). The reported title and details are untrusted text from the reporter; read them on the signal page. Record a change record with a rollback plan, verify it with evidence, then close the signal."
    );
    let criteria = json!([
        "A change record with a rollback and verification plan is verified with evidence",
        "The signal is closed with that change record"
    ]);
    let task:String=sqlx::query_scalar("INSERT INTO tasks(tenant_id,company_id,project_id,title,description,acceptance_criteria,assignee_agent_id,source,source_ref,created_by) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::jsonb,NULL,'incident',$7,$8::text::uuid) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&project).bind(title).bind(description).bind(criteria.to_string()).bind(key).bind(&ctx.user)
        .fetch_one(&mut *ctx.tx).await?;
    sqlx::query("UPDATE signals SET task_id=$2::text::uuid WHERE id=$1::text::uuid")
        .bind(key)
        .bind(&task)
        .execute(&mut *ctx.tx)
        .await?;
    audit(
        ctx,
        id,
        "task",
        &task,
        1,
        ("task.created", "TaskCreated"),
        json!({"projectId":project,"source":"incident","sourceRef":key}),
    )
    .await?;
    Ok((records::signal_dto(&mut ctx.tx, key).await?, None))
}
