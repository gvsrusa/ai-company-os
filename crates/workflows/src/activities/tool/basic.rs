use super::super::{Tx, workspace::s};
use super::{Output, ToolError, ToolResult, artifact};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};
fn input<'a>(v: &'a Value, name: &str, min: usize, max: usize) -> ToolResult<&'a str> {
    let s = v[name].as_str().unwrap_or("").trim();
    if !(min..=max).contains(&s.encode_utf16().count()) {
        return Err(ToolError::input(format!(
            "{name} must be {min}-{max} characters"
        )));
    }
    Ok(s)
}
pub(super) async fn execute(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    run: &Value,
    name: &str,
    args: &Value,
) -> ToolResult<Output> {
    let company = s(run, "company_id");
    let task = s(run, "task_id");
    let data = match name {
        "catalog_search" => {
            let q = input(args, "query", 2, 100)?;
            let rows: Vec<String> = sqlx::query_scalar(include_str!(
                "../../../../../packages/database/sql/catalog-search.sql"
            ))
            .bind(company)
            .bind(q)
            .bind(21i64)
            .fetch_all(&mut **tx)
            .await?;
            let items: Vec<Value> = rows
                .iter()
                .take(20)
                .map(|v| serde_json::from_str(v))
                .collect::<std::result::Result<_, _>>()
                .map_err(|e| ToolError::fatal(e.to_string()))?;
            json!({"coverage":"registered_only","truncated":rows.len()>20,"matches":items})
        }
        "task_details" => {
            let t:Value=sqlx::query_scalar("SELECT jsonb_build_object('title',title,'description',description,'acceptanceCriteria',acceptance_criteria,'state',state) FROM tasks WHERE id=$1::text::uuid")
                .bind(task).fetch_one(&mut **tx).await?;
            let prs:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('number',number,'url',url,'state',state,'headSha',head_sha,'checks',checks_status,'observedAt',to_char(observed_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) FROM pull_requests WHERE task_id=$1::text::uuid ORDER BY created_at")
                .bind(task).fetch_all(&mut **tx).await?;
            let brief = &run["brief_snapshot"];
            let mut data = t;
            if brief.is_object() {
                for k in ["title", "description", "acceptanceCriteria"] {
                    if !brief[k].is_null() {
                        data[k] = brief[k].clone()
                    }
                }
                data["requirements"]=json!(brief["requirements"].as_array().into_iter().flatten().map(|v|json!({"key":v["key"],"version":v["version"],"statement":v["statement"]})).collect::<Vec<_>>());
            }
            data["pullRequests"] = json!(prs);
            data
        }
        "submit_design_concept" => {
            let title = input(args, "title", 1, 200)?;
            let rationale = input(args, "rationale", 1, 5000)?;
            let html = args["html"].as_str().unwrap_or("");
            if html.len() < 20 || html.len() > 200000 {
                return Err(ToolError::input(
                    "html must be a complete document under 200 KB",
                ));
            }
            let brief: Option<String> = sqlx::query_scalar(
                "SELECT design_brief_id::text FROM tasks WHERE id=$1::text::uuid",
            )
            .bind(task)
            .fetch_one(&mut **tx)
            .await?;
            let brief = brief.ok_or_else(|| ToolError::input("this task has no design brief"))?;
            let role: Option<String> =
                sqlx::query_scalar("SELECT design_role FROM agents WHERE id=$1::text::uuid")
                    .bind(s(run, "agent_id"))
                    .fetch_optional(&mut **tx)
                    .await?;
            if role.as_deref().is_none_or(|s| s == "none") {
                return Err(ToolError::input(
                    "this AI employee holds no design role (product designer or creative director), so it cannot submit design concepts",
                ));
            }
            let art = artifact(
                tx,
                scope,
                company,
                "prototype",
                "text/html; charset=utf-8",
                html,
            )
            .await?;
            let id:String=sqlx::query_scalar("INSERT INTO design_concepts(tenant_id,company_id,brief_id,title,rationale,prototype_artifact_id,author_type,author_id,run_id) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,'agent',$7::text::uuid,$8::text::uuid) RETURNING id::text")
                .bind(&scope.tenant_id).bind(company).bind(brief).bind(title).bind(rationale).bind(s(&art,"id")).bind(s(run,"agent_id")).bind(&scope.run_id).fetch_one(&mut **tx).await?;
            return Ok(Output::event(
                json!({"conceptId":id,"status":"submitted for rendering and human review"}),
                json!({"conceptId":id,"artifactId":art["id"]}),
            ));
        }
        _ => return Err(ToolError::input(format!("tool {name} is not implemented"))),
    };
    Ok(Output::new(data))
}
