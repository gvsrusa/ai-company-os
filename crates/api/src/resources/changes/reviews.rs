use super::*;
use axum::extract::Request;
use std::collections::HashSet;

#[derive(Deserialize)]
struct PageToken {
    e: Vec<(usize, String)>,
    p: Vec<String>,
    at: f64,
}
pub(super) async fn mark(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(company): Path<String>,
    req: Request,
) -> Response {
    let result = async move {
        let mut ctx=scope(&app,req.headers(),None,"project.read").await?;
        let company=uuid_param("companyId",&company)?;
        let empty=serde_json::Map::new();
        let obj=if req.extensions().get::<crate::request::JsonBody>().is_none_or(|b|b.0.is_null()){&empty}else{input::object(&req)?};
        let mut errors=Vec::new();
        let token=fields::string(obj,"token",16384,&mut errors);
        let w=Window::parse(obj,true,&mut errors);
        input::check_keys(obj,&["token","since","until","project"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors));}
        ensure_company(&mut ctx.tx,&company).await?;
        let v=open(&app,&w.review_scope(&ctx,&company)?,&token.ok_or(Problem::Internal)?).and_then(|v|serde_json::from_value::<PageToken>(v).ok())
            .filter(|v|(1..=100).contains(&v.e.len()) && v.e.iter().all(|(t,id)|*t<SOURCES.len() && uuid(id)) && !v.p.is_empty() && v.p.iter().all(|id|uuid(id)))
            .ok_or(Problem::ReviewCursor("The review token is invalid or belongs to another page."))?;
        let age=chrono::Utc::now().timestamp_millis() as f64-v.at;
        if !(-60_000.0..=86_400_000.0).contains(&age){return Err(Problem::ReviewCursor("This page is too old to mark reviewed. Reload it and try again."));}
        let visible:i64=sqlx::query_scalar("SELECT count(*) FROM projects WHERE company_id=$1::text::uuid AND id=ANY($2::text[]::uuid[])").bind(&company).bind(&v.p).fetch_one(&mut *ctx.tx).await?;
        if visible as usize!=v.p.iter().collect::<HashSet<_>>().len(){return Err(Problem::Missing);}
        let unique:HashSet<_>=v.e.into_iter().collect();
        let count=unique.len();
        let (types,keys):(Vec<_>,Vec<_>)=unique.into_iter().map(|(n,id)|(SOURCES[n],id)).unzip();
        let marked=sqlx::query("INSERT INTO change_reviews(tenant_id,company_id,user_id,source_type,source_id)
            SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,t,id::uuid FROM unnest($4::text[],$5::text[]) AS entries(t,id) ORDER BY t,id ON CONFLICT DO NOTHING")
            .bind(&ctx.tenant).bind(&company).bind(&ctx.user).bind(types).bind(keys).execute(&mut *ctx.tx).await?.rows_affected() as usize;
        ctx.tx.commit().await?;
        Ok(Entity(json!({"marked":marked,"alreadyReviewed":count-marked})).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
