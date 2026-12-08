//! Root registration by the installation itself, and the operators' inventory of a company.
use super::*;
use axum::{
    extract::{ConnectInfo, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::net::SocketAddr;

fn valid_label(s: &str) -> bool {
    (1..=80).contains(&s.chars().count()) && s.trim() == s && !s.chars().any(char::is_control)
}

pub(super) async fn register(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((installation, handle)): Path<(String, String)>,
    req: Request,
) -> Response {
    respond(
        &id,
        register_root(&app, peer, &installation, &handle, req).await,
    )
}

async fn register_root(
    app: &App,
    peer: SocketAddr,
    installation: &str,
    handle: &str,
    req: Request,
) -> Result<Response, Problem> {
    let installation = uuid_param("installationId", installation)?;
    let (digest, shared) = app.pools.machine(
        &peer,
        req.headers(),
        Some(&format!("folder-roots:{installation}")),
    )?;
    if shared {
        return Err(installation_required());
    }
    let handle = handle_param(handle)?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let generation = obj.get("generation").and_then(Value::as_i64);
    if !generation.is_some_and(|g| (1..=i64::from(i32::MAX)).contains(&g)) {
        errors.push(issue("generation", "Expected an integer from 1"));
    }
    let label = string_field(obj, "label", &mut errors);
    if label.is_some_and(|l| !valid_label(l)) {
        errors.push(issue(
            "label",
            "1-80 characters, no control characters or surrounding spaces",
        ));
    }
    strict(obj, &["generation", "label"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT outcome, root_id::text FROM auth.folder_root_register($1,$2::text::uuid,$3::text::uuid,$4,$5)",
    )
    .bind(&digest)
    .bind(&installation)
    .bind(&handle)
    .bind(generation.ok_or(Problem::Internal)? as i32)
    .bind(label.ok_or(Problem::Internal)?)
    .fetch_optional(&app.db)
    .await?;
    let (outcome, _) = row.ok_or(Problem::PoolUnauthorized)?;
    let body = json!({
        "rootHandle": handle,
        "generation": generation,
        "label": label,
        "outcome": outcome,
    });
    match outcome.as_str() {
        "registered" => Ok((StatusCode::CREATED, Entity(body)).into_response()),
        "updated" | "unchanged" => Ok(Entity(body).into_response()),
        "stale_generation" => Err(read_problem(
            "folder_root_stale_generation",
            "This folder is registered at a later generation; a lower generation changes nothing.",
        )),
        "handle_taken" => Err(read_problem(
            "folder_root_handle_taken",
            "Another active installation registered this folder handle; configure a new handle.",
        )),
        "installation_required" => Err(installation_required()),
        "wrong_installation" => Err(wrong_installation()),
        _ => Err(Problem::Internal),
    }
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "policy.manage").await?;
        let company = uuid_param("companyId", &company)?;
        super::super::ensure_company(&mut ctx.tx, &company).await?;
        let rows = sqlx::query(concat!(
            "SELECT f.id::text, f.handle::text, f.label, f.generation, f.status,
                    f.installation_id::text, f.pool_id::text, p.name AS pool_name,
                    i.status AS installation_status,
                    coalesce(i.status='active' AND i.last_seen_at > now() - ", online!(), ", false) AS online, ",
            iso!("i.last_seen_at"), " AS seen, ", iso!("f.registered_at"), " AS registered, ",
            iso!("f.reported_at"), " AS reported, ", iso!("f.replaced_at"), " AS replaced
               FROM folder_roots f
               JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
               JOIN worker_pools p ON p.tenant_id = f.tenant_id AND p.id = f.pool_id
              WHERE f.company_id = $1::text::uuid
              ORDER BY f.status, f.label, f.registered_at, f.id
              LIMIT 200"
        ))
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let grants = sqlx::query(concat!(
            "SELECT g.root_id::text, g.project_id::text, pr.name, g.version,
                    g.revoked_at IS NULL AS active, ",
            iso!("g.granted_at"), " AS granted, ", iso!("g.revoked_at"), " AS revoked
               FROM project_folder_grants g
               JOIN projects pr ON pr.tenant_id = g.tenant_id AND pr.id = g.project_id
              WHERE g.company_id = $1::text::uuid
              ORDER BY pr.name, g.project_id"
        ))
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut by_root: HashMap<String, Vec<Value>> = HashMap::new();
        for g in grants {
            by_root
                .entry(g.try_get("root_id")?)
                .or_default()
                .push(json!({
                    "projectId": g.try_get::<&str,_>("project_id")?,
                    "projectName": g.try_get::<&str,_>("name")?,
                    "version": g.try_get::<i32,_>("version")?,
                    "active": g.try_get::<bool,_>("active")?,
                    "grantedAt": g.try_get::<&str,_>("granted")?,
                    "revokedAt": g.try_get::<Option<&str>,_>("revoked")?,
                }));
        }
        let items = rows
            .iter()
            .map(|r| {
                let root: &str = r.try_get("id")?;
                Ok(json!({
                    "rootHandle": r.try_get::<&str,_>("handle")?,
                    "label": r.try_get::<&str,_>("label")?,
                    "generation": r.try_get::<i32,_>("generation")?,
                    "state": root_state(r.try_get("status")?, r.try_get("installation_status")?),
                    "installation": {
                        "id": r.try_get::<&str,_>("installation_id")?,
                        "poolId": r.try_get::<&str,_>("pool_id")?,
                        "poolName": r.try_get::<&str,_>("pool_name")?,
                        "status": r.try_get::<&str,_>("installation_status")?,
                        "online": r.try_get::<bool,_>("online")?,
                        "lastSeenAt": r.try_get::<Option<&str>,_>("seen")?,
                    },
                    "registeredAt": r.try_get::<&str,_>("registered")?,
                    "reportedAt": r.try_get::<&str,_>("reported")?,
                    "replacedAt": r.try_get::<Option<&str>,_>("replaced")?,
                    "grants": by_root.remove(root).unwrap_or_default(),
                }))
            })
            .collect::<Result<Vec<_>, Problem>>()?;
        let projects = sqlx::query(
            "SELECT id::text, name FROM projects WHERE company_id = $1::text::uuid AND status <> 'archived'
             ORDER BY name, id LIMIT 200",
        )
        .bind(&company)
        .fetch_all(&mut *ctx.tx)
        .await?
        .iter()
        .map(|p| Ok(json!({"id": p.try_get::<&str,_>("id")?, "name": p.try_get::<&str,_>("name")?})))
        .collect::<Result<Vec<_>, Problem>>()?;
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "companyId": company,
            "items": items,
            "projects": projects,
            "previewDelivery": if preview_available() { "available" } else { "unavailable" },
        })))
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    #[test]
    fn labels_are_bounded_plain_text() {
        assert!(super::valid_label("Customer docs"));
        assert!(!super::valid_label(""));
        assert!(!super::valid_label(" padded"));
        assert!(!super::valid_label("line\nbreak"));
        assert!(!super::valid_label(&"x".repeat(81)));
    }
}
