pub mod dependencies;
pub mod entries;
mod queries;
pub(super) use queries::REPOSITORY;
pub mod write;
use super::{Page, PageKind, Position, Tx, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub enum View {
    Search,
    Departments,
    Products,
    Applications,
    Product,
    Application,
    Interface,
    Version,
}

fn decode(body: &str) -> Result<Value, Problem> {
    serde_json::from_str(body).map_err(|_| Problem::Internal)
}
async fn many(tx: &mut Tx, query: &'static str, id: &str) -> Result<Vec<Value>, Problem> {
    let rows: Vec<String> = sqlx::query_scalar(query)
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    rows.iter().map(|s| decode(s)).collect()
}
async fn one(tx: &mut Tx, query: &'static str, id: &str) -> Result<Value, Problem> {
    let body: String = sqlx::query_scalar(query)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    decode(&body)
}
pub(super) async fn version_dto(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    one(tx, queries::VERSION, id).await
}
async fn company(tx: &mut Tx, id: &str) -> Result<(), Problem> {
    sqlx::query("SELECT 1 FROM companies WHERE id=$1::text::uuid")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)?;
    Ok(())
}
async fn page(
    app: &App,
    tx: &mut Tx,
    tenant: &str,
    company_id: &str,
    query: &str,
    view: View,
) -> Result<Value, Problem> {
    let (kind, name, statement) = match view {
        View::Products => (PageKind::Standard, "products", queries::PRODUCTS),
        View::Applications => (
            PageKind::Applications,
            "applications",
            queries::APPLICATIONS,
        ),
        _ => return Err(Problem::Internal),
    };
    let page = Page::parse(query, kind)?;
    let id = uuid_param("companyId", company_id)?;
    let mut list_scope = format!("{name}:{tenant}:{id}");
    if let Some(project) = &page.project {
        list_scope.push(':');
        list_scope.push_str(project);
    }
    let after: Option<Position> = page
        .cursor
        .as_ref()
        .map(|c| {
            app.cursors
                .open(&list_scope, c)
                .and_then(|v| serde_json::from_str(&v).ok())
                .ok_or(Problem::Cursor)
        })
        .transpose()?;
    company(tx, &id).await?;
    let q = sqlx::query(statement)
        .bind(&id)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind((page.limit + 1) as i64);
    let q = if matches!(view, View::Applications) {
        q.bind(&page.project)
    } else {
        q
    };
    let rows = q.fetch_all(&mut **tx).await?;
    let docs = rows
        .iter()
        .take(page.limit)
        .map(|row| decode(row.try_get("body")?))
        .collect::<Result<Vec<_>, _>>()?;
    let next = if rows.len() > page.limit {
        let last = &rows[page.limit - 1];
        let pos = Position {
            ts: last.try_get("cursor_ts")?,
            id: last.try_get("id")?,
        };
        Some(app.cursors.seal(
            &list_scope,
            &serde_json::to_string(&pos).map_err(|_| Problem::Internal)?,
        ))
    } else {
        None
    };
    Ok(json!({"items":docs,"nextCursor":next}))
}
async fn application(tx: &mut Tx, id: &str) -> Result<Value, Problem> {
    let mut doc = one(tx, queries::APPLICATION, id).await?;
    doc["repositories"] = json!(many(tx, queries::REPOS, id).await?);
    let mut interfaces = many(tx, queries::INTERFACES, id).await?;
    let mut versions: HashMap<String, Vec<Value>> = HashMap::new();
    for v in many(tx, queries::APP_VERSIONS, id).await? {
        let interface = v["interfaceId"]
            .as_str()
            .ok_or(Problem::Internal)?
            .to_owned();
        versions.entry(interface).or_default().push(v);
    }
    for i in &mut interfaces {
        let key = i["id"].as_str().ok_or(Problem::Internal)?;
        i["versions"] = json!(versions.remove(key).unwrap_or_default());
    }
    doc["interfaces"] = json!(interfaces);
    doc["dataAssets"] = json!(many(tx, queries::ASSETS, id).await?);
    doc["consumes"] = json!(many(tx, queries::CONSUMES, id).await?);
    doc["consumedBy"] = json!(many(tx, queries::CONSUMED_BY, id).await?);
    Ok(doc)
}
fn search_term(raw: &str) -> Result<String, Problem> {
    use super::input::{check_keys, invalid, text};
    let mut params = serde_json::Map::new();
    for (field, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        let v = params.entry(field.into_owned()).or_insert(Value::Null);
        *v = match std::mem::take(v) {
            Value::Null => json!(value),
            Value::Array(mut a) => {
                a.push(json!(value));
                Value::Array(a)
            }
            first => json!([first, value]),
        };
    }
    let mut errors = vec![];
    let term = text(params.get("q"), "q", 2, 100, &mut errors);
    check_keys(&params, &["q"], &mut errors);
    if errors.is_empty() {
        Ok(term.ok_or(Problem::Internal)?.to_string())
    } else {
        Err(invalid(errors))
    }
}

async fn get(
    app: &App,
    headers: &HeaderMap,
    view: View,
    id: &str,
    query: &str,
) -> Result<Entity, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let tx = &mut ctx.tx;
    let data = match view {
        View::Search => {
            let term = search_term(query)?;
            let id = uuid_param("companyId", id)?;
            company(tx, &id).await?;
            let rows: Vec<String> = sqlx::query_scalar(include_str!(
                "../../../../packages/database/sql/catalog-search.sql"
            ))
            .bind(&id)
            .bind(term)
            .bind(51_i64)
            .fetch_all(&mut **tx)
            .await?;
            let items = rows
                .iter()
                .take(50)
                .map(|s| decode(s))
                .collect::<Result<Vec<_>, _>>()?;
            json!({"items":items,"truncated":rows.len()>50,"coverage":"registered_only"})
        }
        View::Departments => {
            let company_id = uuid_param("companyId", id)?;
            company(tx, &company_id).await?;
            json!({"items":many(tx,queries::DEPARTMENTS,&company_id).await?})
        }
        View::Products | View::Applications => page(app, tx, &ctx.tenant, id, query, view).await?,
        View::Product => one(tx, queries::PRODUCT, &uuid_param("productId", id)?).await?,
        View::Application => application(tx, &uuid_param("applicationId", id)?).await?,
        View::Interface => {
            let id = uuid_param("interfaceId", id)?;
            let row = sqlx::query(queries::INTERFACE)
                .bind(&id)
                .fetch_optional(&mut **tx)
                .await?
                .ok_or(Problem::Missing)?;
            let mut doc = decode(row.try_get("body")?)?;
            doc["applicationName"] = json!(row.try_get::<String, _>("name")?);
            doc["versions"] = json!(many(tx, queries::INTERFACE_VERSIONS, &id).await?);
            doc
        }
        View::Version => {
            let id = uuid_param("versionId", id)?;
            let row = sqlx::query(queries::VERSION)
                .bind(&id)
                .fetch_optional(&mut **tx)
                .await?
                .ok_or(Problem::Missing)?;
            let mut doc = decode(row.try_get("body")?)?;
            doc["contract"] = decode(row.try_get("contract")?)?;
            doc["evidenceIds"] = json!(row.try_get::<Vec<String>, _>("evidence")?);
            doc
        }
    };
    ctx.tx.commit().await?;
    Ok(Entity(data))
}
pub async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Extension(view): Extension<View>,
    Path(key): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Response {
    get(
        &app,
        &headers,
        view,
        &key,
        query.as_deref().unwrap_or_default(),
    )
    .await
    .map(IntoResponse::into_response)
    .unwrap_or_else(|e| e.response(&id))
}
