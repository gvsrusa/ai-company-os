use super::{profiles, scope, uuid_param};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sqlx::Row;

pub async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app,&headers,None,"run.read").await?;
        let key = uuid_param("checkId",&key)?;
        let row = sqlx::query(r#"SELECT runner_image,
            json_build_object(
                'id',id,'taskId',task_id,'agentId',agent_id,'repositoryId',repository_id,
                'repositoryName',owner_name||'/'||repo_name,'defaultBranch',default_branch,
                'commitSha',commit_sha,'profile',test_profile,'execution',execution,
                'workerPoolId',worker_pool_id,'status',status,'report',report,'logSha256',log_sha256,
                'log',log,'logTruncated',false,'failureReason',failure_reason,'requestedBy',requested_by,
                'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'deadlineAt',to_char(deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'finishedAt',to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            )::text AS body FROM repository_baseline_checks WHERE id=$1::text::uuid"#)
            .bind(&key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let mut check:Value = serde_json::from_str(row.try_get("body")?).map_err(|_|Problem::Internal)?;
        check["profile"] = profiles::snapshot(&check["profile"],row.try_get("runner_image")?);
        ctx.tx.commit().await?;
        Ok(Entity(check).into_response())
    }.await;
    result.unwrap_or_else(|e: Problem| e.response(&id))
}
