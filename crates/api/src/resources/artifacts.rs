use super::{scope, uuid_param};
use crate::{
    App,
    http::{Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};

/// The incumbent artifact handler streams its bytes with res.end and never negotiates a 304.
#[derive(Clone, Copy)]
pub(crate) struct RawArtifact;

pub async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"project.read").await?;
        let key=uuid_param("artifactId",&raw)?;
        let (mime,kind,sha,bytes):(String,String,String,Vec<u8>)=sqlx::query_as(
            "SELECT content_type,kind,sha256,bytes FROM artifacts WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid
             AND (kind <> 'data_export' OR $3) AND kind NOT IN ('workbook','workbook_csv','production_image','document','form','deck','markdown','pdf')"
        ).bind(&key).bind(&ctx.tenant).bind(matches!(ctx.role.as_str(),"owner"|"admin")).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        let export=kind=="data_export";
        let mime=if mime=="image/png"{"image/png"}else if export{"text/csv; charset=utf-8"}else{"text/plain; charset=utf-8"};
        let disposition=if export {format!("attachment; filename=\"export-{raw}.csv\"")}else{"inline".into()};
        let mut response=([
            (header::CONTENT_TYPE,mime),(header::CONTENT_DISPOSITION,disposition.as_str()),
            (header::CONTENT_SECURITY_POLICY,"default-src 'none'; sandbox"),
            (header::CACHE_CONTROL,"private, max-age=31536000, immutable"),(header::ETAG,&format!("\"{sha}\""))
        ],bytes).into_response();
        response.extensions_mut().insert(RawArtifact);
        Ok(response)
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
