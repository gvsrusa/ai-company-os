use super::*;
const BOUND: usize = 25;
pub(in crate::resources::readiness) async fn handle(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &tenant, raw.as_deref().unwrap_or(""))
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn named(id: &str, name: &str) -> Value {
    json!({"id":id,"name":name})
}
fn project_row(r: &PgRow) -> Result<Value, Problem> {
    Ok(
        json!({"project":named(r.try_get("id")?,r.try_get("name")?), "company":named(r.try_get("company_id")?,r.try_get("company_name")?)}),
    )
}
fn accepted(mut project: Value, activation: &Value) -> Value {
    for k in ["taskId", "taskTitle", "acceptedBy", "acceptedAt"] {
        project[k] = activation[k].clone();
    }
    project
}
async fn first_project(tx: &mut Tx, asked: Option<&str>) -> Result<Value, Problem> {
    let rows=sqlx::query("SELECT id::text,name FROM companies c WHERE status<>'archived' AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.company_id=c.id) ORDER BY name,id LIMIT 26").fetch_all(&mut **tx).await?;
    let companies = rows
        .iter()
        .take(BOUND)
        .map(|r| Ok(named(r.try_get("id")?, r.try_get("name")?)))
        .collect::<Result<Vec<_>, Problem>>()?;
    let mut chosen = companies
        .iter()
        .find(|v| v["id"].as_str() == asked)
        .cloned();
    let mut created = Value::Null;
    if let Some(id) = asked
        && chosen.is_none()
    {
        let row=sqlx::query("SELECT c.name,c.status,p.id::text AS project_id,p.name AS project_name,p.status AS project_status FROM companies c LEFT JOIN LATERAL(SELECT id,name,status FROM projects WHERE company_id=c.id ORDER BY created_at DESC,id DESC LIMIT 1)p ON true WHERE c.id=$1::text::uuid").bind(id).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
        let company = named(id, row.try_get("name")?);
        if let Some(id) = row.try_get::<Option<&str>, _>("project_id")? {
            created = json!({"company":company,"project":named(id,row.try_get("project_name")?),"status":row.try_get::<&str,_>("project_status")?});
        } else if row.try_get::<&str, _>("status")? != "archived" {
            chosen = Some(company);
        }
    }
    if chosen.is_none() && created.is_null() {
        chosen = companies.first().cloned();
    }
    Ok(json!({"companies":companies,"more":rows.len()>BOUND,"chosen":chosen,"created":created}))
}
async fn read(
    app: &App,
    headers: &HeaderMap,
    tenant: &str,
    raw: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, Some(tenant), "project.read").await?;
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let project = fields
        .get("project")
        .and_then(|_| query::uuid(&fields, "project", &mut errors));
    let company = fields
        .get("company")
        .and_then(|_| query::uuid(&fields, "company", &mut errors));
    input::check_keys(&fields, &["project", "company"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let first = first_project(&mut ctx.tx, company).await?;
    let rows = sqlx::query(include_str!("candidates.sql"))
        .fetch_all(&mut *ctx.tx)
        .await?;
    let mut candidates = Vec::new();
    let mut default = None;
    let mut pick = None;
    for row in rows.iter().take(BOUND) {
        let obj = project_row(row)?;
        let id = project_id(&obj)?;
        if Some(id) == project {
            pick = Some(obj.clone());
        }
        if default.is_none() {
            default = Some(obj.clone());
        }
        let mut candidate = obj;
        candidate["lastActivityAt"] = json!(row.try_get::<&str, _>("activity")?);
        candidates.push(candidate);
    }
    let mut completed = Value::Null;
    if let Some(id) = project
        && pick.is_none()
    {
        let row=sqlx::query("SELECT p.id::text,p.name,p.company_id::text,c.name AS company_name,p.status FROM projects p JOIN companies c ON c.id=p.company_id WHERE p.id=$1::text::uuid").bind(id).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let named = project_row(&row)?;
        let activation: Option<String> = sqlx::query_scalar(include_str!("activation.sql"))
            .bind(id)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        if let Some(raw) = activation {
            completed = accepted(named, &decode(&raw)?);
        } else if row.try_get::<&str, _>("status")? != "archived" {
            pick = Some(named);
        }
    }
    let mut selected = Value::Null;
    if let Some(mut p) = pick.or(default) {
        let check = checklist(app, &mut ctx, project_id(&p)?, Options::default()).await?;
        if !check["activation"].is_null() {
            completed = accepted(p, &check["activation"]);
        } else {
            let steps = check["steps"].as_array().ok_or(Problem::Internal)?;
            let todo = steps.iter().find(|v| v["state"] == "todo");
            p["done"] = json!(
                steps
                    .iter()
                    .filter(|v| v["state"] == "done" || v["state"] == "not_applicable")
                    .count()
            );
            p["total"] = json!(steps.len());
            p["delivering"] = json!(
                check["rescanning"] != true
                    && (!check["firstSuccessfulRun"].is_null()
                        || steps
                            .iter()
                            .any(|v| v["key"] == "run_preview" && v["subject"]["type"] == "run"))
            );
            p["next"] = json!(todo.or_else(|| steps.iter().find(|v| v["state"] == "waiting")));
            p["actionStep"] = json!(
                steps
                    .iter()
                    .find(|v| v["state"] == "todo" && !v["nextAction"].is_null())
                    .or_else(|| if todo.is_some() {
                        None
                    } else {
                        steps
                            .iter()
                            .find(|v| v["state"] == "done" && !v["nextAction"].is_null())
                    })
            );
            p["nextTask"] = check["nextTask"].clone();
            selected = p;
        }
    }
    ctx.tx.commit().await?;
    Ok(Entity(json!({"candidates":candidates,"more":rows.len()>BOUND,"selected":selected,"accepted":completed,"firstProject":first,"generatedAt":now()})).into_response())
}
fn project_id(p: &Value) -> Result<&str, Problem> {
    p["project"]["id"].as_str().ok_or(Problem::Internal)
}
