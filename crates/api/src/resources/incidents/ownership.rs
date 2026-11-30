use super::*;

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("companyId", &key)?;
        ensure_company(&mut ctx.tx, &key).await?;
        let rows: Vec<String> = sqlx::query_scalar(include_str!("ownership.sql"))
            .bind(&key)
            .bind(None::<&str>)
            .fetch_all(&mut *ctx.tx)
            .await?;
        let items = rows
            .iter()
            .map(|s| parse(s))
            .collect::<Result<Vec<_>, _>>()?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(json!({"items":items})).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
pub(super) async fn assign(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
async fn update(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("applicationId", key)?;
    let expected = write::expected(req.headers())?;
    let obj = input::object(&req)?;
    let field = "onCallUserId";
    let mut errors = Vec::new();
    let person = match obj.get(field) {
        Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if !crate::resources::valid_dto_uuid(s) {
                errors.push(issue(field, "Invalid UUID"));
            }
            Some(s)
        }
        v => {
            errors.push(issue(
                field,
                &format!("Invalid input: expected string, received {}", type_name(v)),
            ));
            None
        }
    };
    input::check_keys(obj, &[field], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let (company, version): (String, i32) = sqlx::query_as(
        "SELECT company_id::text,version FROM applications WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(STALE);
    }
    if let Some(person) = person {
        active_member(&mut ctx.tx, person, field).await?;
    }
    let version:i32=sqlx::query_scalar("UPDATE applications SET on_call_user_id=$1::text::uuid WHERE id=$2::text::uuid RETURNING version")
        .bind(person).bind(&key).fetch_one(&mut *ctx.tx).await.map_err(|err| if err.as_database_error().is_some_and(|e|e.is_foreign_key_violation()){
            Problem::InvalidDetail("onCallUserId must be a member.")
        }else{err.into()})?;
    audit(
        &mut ctx,
        id,
        "application",
        &key,
        version,
        ("application.on_call_set", "ApplicationOnCallSet"),
        json!({"onCallUserId":person}),
    )
    .await?;
    let raw: String = sqlx::query_scalar(include_str!("ownership.sql"))
        .bind(company)
        .bind(&key)
        .fetch_one(&mut *ctx.tx)
        .await?;
    let view = parse(&raw)?;
    ctx.tx.commit().await?;
    Ok(write::versioned(view))
}
