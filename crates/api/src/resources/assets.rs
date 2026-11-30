//! Company asset lineage, including active environment-specific dependency and deployment edges.
use super::*;
use crate::{idempotency::PostKey, tenants::issue};
use axum::{
    Router,
    extract::Request,
    http::StatusCode,
    routing::{get, post},
};
const TYPES: &[&str] = &[
    "product",
    "application",
    "repository",
    "artifact",
    "deployment",
    "interface",
    "data_asset",
];
const LINEAGE: &[&str] = &["data_asset", "interface", "artifact"];
pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/companies/{company_id}/asset-relations", post(declare))
        .route("/v1/assets/{asset_type}/{asset_id}/graph", get(graph))
}

async fn graph(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((kind, key)): Path<(String, String)>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Response {
    let result=async{
        let mut ctx=scope(&app,&headers,None,"catalog.read").await?;
        let mut errors=vec![];
        input::choice("(body)",Some(&json!(kind)),TYPES,&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors))}
        let key=uuid_param("assetId",&key)?;
        let fields=query::fields(raw.as_deref().unwrap_or(""));
        let depth=query::integer(&fields,"depth",2,1,Some(4),&mut errors);
        for (key,options) in [("direction",&["up","down"][..]),("environment",&["development","staging","production"][..])]{
            if fields.contains_key(key){input::choice(key,fields.get(key),options,&mut errors);}
        }
        input::check_keys(&fields,&["depth","direction","environment"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors))}
        let direction=fields.get("direction").and_then(Value::as_str).unwrap_or("down");
        let doc:String=sqlx::query_scalar(concat!(include_str!("assets/graph.sql"),include_str!("assets/relation.sql"),
            " ORDER BY r.observed_at,r.id) FROM wired r JOIN nodes f ON (f.kind,f.id)=(r.from_type,r.from_id) JOIN nodes t ON (t.kind,t.id)=(r.to_type,r.to_id)),'[]'),
             'truncated',(SELECT count(*)>500 FROM page))::text WHERE EXISTS (SELECT 1 FROM named WHERE depth=0 AND name IS NOT NULL)"
        )).bind(kind).bind(&key).bind(direction).bind(depth as i32).bind(fields.get("environment").and_then(Value::as_str)).bind(&ctx.tenant).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;Ok(Entity(serde_json::from_str(&doc).map_err(|_|Problem::Internal)?).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}

fn fields(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut result = json!({});
    let mut errors = vec![];
    let keys = [
        "fromType",
        "fromId",
        "relation",
        "toType",
        "toId",
        "evidenceId",
    ];
    for key in keys {
        let v = obj.get(key);
        match key {
            "fromType" | "toType" => input::choice(key, v, LINEAGE, &mut errors),
            "relation" => {
                if v.and_then(Value::as_str) != Some("derives_from") {
                    errors.push(issue(key, r#"Invalid input: expected "derives_from""#));
                }
            }
            "evidenceId" if v.is_none_or(Value::is_null) => {}
            _ => {
                if integration_input::string(key, v, &mut errors)
                    .is_some_and(|s| !valid_dto_uuid(s))
                {
                    errors.push(issue(key, "Invalid UUID"));
                }
            }
        }
        result[key] = json!(v);
    }
    input::check_keys(obj, &keys, &mut errors);
    if errors.is_empty() {
        Ok(result)
    } else {
        Err(input::invalid(errors))
    }
}

async fn declare(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    create(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn create(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let company = uuid_param("companyId", key)?;
    let body = fields(&req)?;
    let idem = PostKey::new(
        req.headers(),
        &ctx.user,
        Some(&ctx.tenant),
        req.uri().path(),
        &body,
    )?;
    if let Some((status, dto)) = idem.replay(&mut ctx.tx).await? {
        ctx.tx.commit().await?;
        return Ok((status, Entity(dto)).into_response());
    }
    ensure_company(&mut ctx.tx, &company).await?;
    let attr = |k: &str| body[k].as_str();
    if body["fromType"] == body["toType"]
        && attr("fromId")
            .zip(attr("toId"))
            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
    {
        return Err(Problem::InvalidInput(
            "An asset cannot derive from itself.",
            json!([issue("toId", "must differ from fromId")]),
        ));
    }
    if let Some(e) = attr("evidenceId") {
        sqlx::query(
            "SELECT 1 FROM evidence_records WHERE id=$1::text::uuid AND company_id=$2::text::uuid",
        )
        .bind(e)
        .bind(&company)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    }
    let doc:String=sqlx::query_scalar(concat!("WITH r AS (INSERT INTO asset_relations (tenant_id,company_id,from_type,from_id,relation,to_type,to_id,origin,evidence_id,created_by)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4::text::uuid,'derives_from',$5,$6::text::uuid,'declared',$7::text::uuid,$8::text::uuid) RETURNING *) SELECT ",include_str!("assets/relation.sql"),"::text FROM r"))
        .bind(&ctx.tenant).bind(&company).bind(attr("fromType")).bind(attr("fromId")).bind(attr("toType")).bind(attr("toId")).bind(attr("evidenceId")).bind(&ctx.user).fetch_one(&mut *ctx.tx).await.map_err(|e|match e.as_database_error(){
            Some(d) if d.is_unique_violation()=>Problem::ResourceConflict("This lineage is already recorded."),Some(d) if d.is_foreign_key_violation()=>Problem::Missing,_=>e.into()
        })?;
    let dto: Value = serde_json::from_str(&doc).map_err(|_| Problem::Internal)?;
    let field = |k: &str| dto[k].as_str().ok_or(Problem::Internal);
    let key = field("id")?;
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key,kind:"asset_relation",version:1}.record(&mut ctx.tx,"asset_relation.declared","AssetRelationDeclared",
        json!({"companyId":company,"from":format!("{}:{}",field("fromType")?,field("fromId")?),"relation":"derives_from","to":format!("{}:{}",field("toType")?,field("toId")?),"evidenceId":dto["evidenceId"]}),
        json!({"relationId":key,"companyId":company,"fromType":dto["fromType"],"fromId":dto["fromId"],"relation":"derives_from","toType":dto["toType"],"toId":dto["toId"]})).await?;
    idem.store(&mut ctx.tx, &dto).await?;
    ctx.tx.commit().await?;
    Ok((StatusCode::CREATED, Entity(dto)).into_response())
}
