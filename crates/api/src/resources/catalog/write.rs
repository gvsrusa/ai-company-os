use super::{company, decode, one, queries};
use crate::resources::{
    Tx,
    change::Change,
    input::{check_keys, invalid, object, text},
    scope, uuid_param, valid_dto_uuid,
    write::{expected, response},
};
use crate::{
    App,
    http::{Problem, RequestId},
    idempotency::PostKey,
    tenants::{issue, type_name},
};
use axum::{
    extract::{Extension, Path, Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};

#[derive(Copy, Clone, PartialEq)]
pub enum Kind {
    Department,
    Product,
    Application,
}
const APP_STATES: &[&str] = &["planned", "development", "live", "deprecated", "retired"];
const PRODUCT_STATES: &[&str] = &["idea", "building", "live", "maintained", "retired"];
impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Department => "department",
            Self::Product => "product",
            Self::Application => "application",
        }
    }
    fn field(self) -> &'static str {
        match self {
            Self::Department => "departmentId",
            Self::Product => "productId",
            Self::Application => "applicationId",
        }
    }
    fn missing(self) -> &'static str {
        match self {
            Self::Department => "The parent department was not found in this company.",
            Self::Product => "The owner department was not found in this company.",
            Self::Application => {
                "The product, owning project or department was not found in this company."
            }
        }
    }
    fn duplicate(self) -> &'static str {
        match self {
            Self::Department => "A department with this URL name already exists in the company.",
            Self::Product => "A product with this URL name already exists in the company.",
            Self::Application => "An application with this URL name already exists in the company.",
        }
    }
    fn stale(self) -> &'static str {
        match self {
            Self::Department => "The department changed since you loaded it. Reload and retry.",
            _ => "The application changed since you loaded it. Reload and retry.",
        }
    }
    fn fields(self, creating: bool) -> &'static [&'static str] {
        match (self, creating) {
            (Self::Department, true) => &["slug", "name", "parentDepartmentId", "managerUserId"],
            (Self::Department, false) => &["name", "parentDepartmentId", "managerUserId"],
            (Self::Product, _) => &[
                "slug",
                "name",
                "description",
                "ownerDepartmentId",
                "lifecycle",
            ],
            (Self::Application, true) => &[
                "slug",
                "name",
                "description",
                "productId",
                "owningProjectId",
                "owningDepartmentId",
                "lifecycleState",
            ],
            (Self::Application, false) => &["lifecycleState"],
        }
    }
}

fn input(req: &Request, kind: Kind, creating: bool) -> Result<Value, Problem> {
    let obj = object(req)?;
    let fields = kind.fields(creating);
    let mut out = json!({});
    let mut errors = vec![];
    for &field in fields {
        let v = obj.get(field);
        if v.is_none() && !creating && kind == Kind::Department {
            continue;
        }
        match field {
            "name" | "description" => {
                if field == "description" && v.is_none() {
                    out[field] = json!("");
                    continue;
                }
                let min = usize::from(field == "name");
                let max = if min == 1 { 200 } else { 2000 };
                if let Some(s) = text(v, field, min, max, &mut errors) {
                    out[field] = json!(s);
                }
            }
            "slug" => {
                if let Some(s) = v.and_then(Value::as_str) {
                    if !(3..=63).contains(&s.len())
                        || s.starts_with('-')
                        || !s
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    {
                        errors.push(issue(field,"must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen"));
                    }
                    out[field] = json!(s);
                } else {
                    errors.push(issue(
                        field,
                        &format!("Invalid input: expected string, received {}", type_name(v)),
                    ));
                }
            }
            "lifecycle" | "lifecycleState" => {
                let (states, default) = if field == "lifecycle" {
                    (PRODUCT_STATES, "building")
                } else {
                    (APP_STATES, "development")
                };
                if v.is_none() && creating {
                    out[field] = json!(default);
                } else if v
                    .and_then(Value::as_str)
                    .is_some_and(|s| states.contains(&s))
                {
                    out[field] = v.cloned().unwrap_or_default();
                } else {
                    errors.push(issue(
                        field,
                        &format!(
                            "Invalid option: expected one of {}",
                            states
                                .iter()
                                .map(|s| json!(s).to_string())
                                .collect::<Vec<_>>()
                                .join("|")
                        ),
                    ));
                }
            }
            _ => {
                let nullable = !matches!(field, "productId" | "owningProjectId");
                if nullable && v.is_none_or(Value::is_null) {
                    out[field] = Value::Null;
                } else if let Some(s) = v.and_then(Value::as_str) {
                    if !valid_dto_uuid(s) {
                        errors.push(issue(field, "Invalid UUID"));
                    }
                    out[field] = json!(s);
                } else {
                    errors.push(issue(
                        field,
                        &format!("Invalid input: expected string, received {}", type_name(v)),
                    ));
                }
            }
        }
    }
    check_keys(obj, fields, &mut errors);
    if !creating && kind == Kind::Department && obj.is_empty() {
        errors.push(issue(
            "(body)",
            "at least one of name, parentDepartmentId, managerUserId is required",
        ));
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(invalid(errors))
    }
}

async fn manager(tx: &mut Tx, data: &Value) -> Result<(), Problem> {
    if let Some(id) = data["managerUserId"].as_str() {
        let active:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1::text::uuid AND state='active' AND role<>'service')").bind(id).fetch_one(&mut **tx).await?;
        if !active {
            return Err(Problem::InvalidInput(
                "managerUserId must be an active member of this tenant.",
                json!([issue(
                    "managerUserId",
                    "not an active member of this tenant"
                )]),
            ));
        }
    }
    Ok(())
}
fn db_problem(kind: Kind, e: sqlx::Error) -> Problem {
    match e.as_database_error() {
        Some(d) if d.is_unique_violation() => Problem::SlugTaken(kind.duplicate()),
        Some(d) if d.is_foreign_key_violation() => Problem::MissingDetail(kind.missing()),
        Some(d) if kind == Kind::Department && d.is_check_violation() => Problem::ResourceConflict(
            "This change would create a cycle in the department hierarchy.",
        ),
        _ => e.into(),
    }
}

async fn insert(
    app: &App,
    kind: Kind,
    req: Request,
    id: &RequestId,
    parent: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let parent = uuid_param("companyId", parent)?;
    let data = input(&req, kind, true)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &data,
    )?;
    let tx = &mut ctx.tx;
    if let Some((status, item)) = idem.replay(tx).await? {
        ctx.tx.commit().await?;
        return response(status, item);
    }
    company(tx, &parent).await?;
    manager(tx, &data).await?;
    let (q, event) = match kind {
        Kind::Department => (queries::CREATE_DEPARTMENT, "DepartmentCreated"),
        Kind::Product => (queries::CREATE_PRODUCT, "ProductCreated"),
        Kind::Application => (queries::CREATE_APPLICATION, "ApplicationCreated"),
    };
    let raw: String = sqlx::query_scalar(q)
        .bind(&ctx.tenant)
        .bind(&parent)
        .bind(data.to_string())
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_problem(kind, e))?;
    let doc = decode(&raw)?;
    let key = doc["id"].as_str().ok_or(Problem::Internal)?;
    let metadata = match kind {
        Kind::Department => {
            json!({"slug":doc["slug"],"parentDepartmentId":doc["parentDepartmentId"],"managerUserId":doc["managerUserId"]})
        }
        Kind::Product => json!({"slug":doc["slug"],"name":doc["name"]}),
        Kind::Application => {
            sqlx::query("INSERT INTO asset_relations(tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,created_by)
              VALUES($1::text::uuid,$2::text::uuid,'product',$3::text::uuid,'contains','application',$4::text::uuid,'catalog',$5::text::uuid)
              ON CONFLICT(tenant_id,from_type,from_id,relation,to_type,to_id) DO NOTHING")
              .bind(&ctx.tenant).bind(&parent).bind(doc["productId"].as_str()).bind(key).bind(&ctx.user).execute(&mut **tx).await?;
            json!({"slug":doc["slug"],"productId":doc["productId"],"owningProjectId":doc["owningProjectId"]})
        }
    };
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key,
        kind: kind.name(),
        version: 1,
    }
    .record(
        tx,
        &format!("{}.created", kind.name()),
        event,
        metadata,
        json!({kind.field():key,"companyId":parent}),
    )
    .await?;
    idem.store(tx, &doc).await?;
    ctx.tx.commit().await?;
    response(StatusCode::CREATED, doc)
}

async fn update(
    app: &App,
    kind: Kind,
    req: Request,
    id: &RequestId,
    key: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param(kind.field(), key)?;
    let want = expected(req.headers())?;
    let data = input(&req, kind, false)?;
    let tx = &mut ctx.tx;
    let (get, update, event) = match kind {
        Kind::Department => (
            queries::DEPARTMENT,
            queries::UPDATE_DEPARTMENT,
            "DepartmentUpdated",
        ),
        Kind::Application => (
            queries::APP_ROW,
            queries::UPDATE_APPLICATION,
            "ApplicationUpdated",
        ),
        Kind::Product => return Err(Problem::Internal),
    };
    let old = one(tx, get, &key).await?;
    let version = old["version"].as_i64().ok_or(Problem::Internal)?;
    if want != version {
        return Err(Problem::PreconditionFailed(
            kind.stale(),
            Some(version as i32),
        ));
    }
    manager(tx, &data).await?;
    if data["parentDepartmentId"]
        .as_str()
        .is_some_and(|p| p.eq_ignore_ascii_case(&key))
    {
        return Err(Problem::ResourceConflict(
            "This change would create a cycle in the department hierarchy.",
        ));
    }
    if kind == Kind::Application {
        let from = old["lifecycleState"].as_str().ok_or(Problem::Internal)?;
        let to = data["lifecycleState"].as_str().ok_or(Problem::Internal)?;
        if APP_STATES.iter().position(|s| *s == to) < APP_STATES.iter().position(|s| *s == from) {
            return Err(Problem::LifecycleConflict(format!(
                "An application's lifecycle only moves forward; {from} cannot become {to}."
            )));
        }
    }
    let raw: String = sqlx::query_scalar(update)
        .bind(&key)
        .bind(want)
        .bind(data.to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_problem(kind, e))?
        .ok_or(Problem::PreconditionFailed(kind.stale(), None))?;
    let doc = decode(&raw)?;
    let (meta, payload) = if kind == Kind::Application {
        (
            json!({"lifecycleState":{"from":old["lifecycleState"],"to":doc["lifecycleState"]}}),
            json!({"applicationId":key,"lifecycleState":doc["lifecycleState"]}),
        )
    } else {
        let keys = [
            ("name", "name"),
            ("parentDepartmentId", "parent_department_id"),
            ("managerUserId", "manager_user_id"),
        ];
        let mut meta = data.clone();
        meta["changed"] = json!(
            keys.iter()
                .filter(|(k, _)| data.get(*k).is_some())
                .map(|(_, column)| column)
                .collect::<Vec<_>>()
        );
        meta["fromVersion"] = json!(want);
        meta["toVersion"] = doc["version"].clone();
        (
            meta,
            json!({"departmentId":key,"companyId":doc["companyId"],"version":doc["version"]}),
        )
    };
    Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &key,
        kind: kind.name(),
        version: 1,
    }
    .record(
        tx,
        &format!("{}.updated", kind.name()),
        event,
        meta,
        payload,
    )
    .await?;
    ctx.tx.commit().await?;
    response(StatusCode::OK, doc)
}

pub async fn create(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(kind): Extension<Kind>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    insert(&app, kind, req, &id, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
pub async fn patch(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(kind): Extension<Kind>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    update(&app, kind, req, &id, &key)
        .await
        .unwrap_or_else(|e| e.response(&id))
}
