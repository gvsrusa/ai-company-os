//! Inspect and verify the final file revisions of a prior task attempt under tenant RLS.
use super::*;
use axum::{Router, routing::get};
use ring::digest::{Context, SHA256};

pub fn router() -> Router<App> {
    Router::new()
        .route("/v1/agent-runs/{run_id}/file-start", get(describe))
        .route("/v1/tasks/{task_id}/file-start-attempts", get(attempts))
        .route("/v1/agent-runs/{run_id}/continuation", get(continuation))
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    eligible: bool,
    refusal: Option<Value>,
    terminal: Option<Value>,
    base_sha: Option<String>,
    repository_id: Option<String>,
    files: Vec<Value>,
    total_bytes: i64,
    manifest_digest: Option<String>,
    last_test: Option<Value>,
}

impl Source {
    fn refuse(mut self, code: &str, message: &str) -> Self {
        self.refusal = Some(json!({"code":code,"message":message}));
        self
    }
}

async fn resolve(tx: &mut Tx, run: &str, row: PgRow) -> Result<Source, Problem> {
    let mut source = Source {
        repository_id: row.try_get("source_repo")?,
        ..Default::default()
    };
    let state: &str = row.try_get("state")?;
    let seq: Option<i32> = row.try_get("seq")?;
    let Some(seq) = seq.filter(|_| matches!(state, "succeeded" | "failed" | "cancelled")) else {
        return Ok(source.refuse("not_terminal", "This run has not ended yet."));
    };
    source.terminal = Some(
        json!({"seq":seq,"type":row.try_get::<&str,_>("kind")?,"recordedAt":row.try_get::<&str,_>("recorded_at")?}),
    );
    if row.try_get("published")? {
        return Ok(source.refuse("pull_request","This run opened a pull request. Request rework on the task to continue from the reviewed pull request instead."));
    }
    if row.try_get("unsettled")? {
        return Ok(source.refuse("publication_unresolved","This run began publishing but no pull request was recorded, so what reached GitHub is unknown. Check the repository and start a clean run."));
    }
    let Some(base) = row.try_get::<Option<&str>, _>("base")? else {
        return Ok(source.refuse(
            "no_workspace",
            "This run never prepared a working copy, so it has no recorded base commit.",
        ));
    };
    source.base_sha = Some(base.to_owned());
    if row.try_get("continuation")? {
        return Ok(source.refuse("continuation","This run continued a reviewed pull request. Request rework on the task to continue from that pull request instead."));
    }

    let versions = sqlx::query(include_str!("file_starts/versions.sql"))
        .bind(run)
        .bind(seq)
        .fetch_all(&mut **tx)
        .await?;
    let missing = |s: Source| {
        s.refuse(
            "artifact_missing",
            "The stored content of a final file of this run is missing.",
        )
    };
    let mut last_write = -1;
    for v in &versions {
        if v.try_get::<Option<&str>, _>("path")?
            .is_none_or(str::is_empty)
        {
            return Ok(missing(source));
        }
        if let Some(seq) = v.try_get::<Option<i32>, _>("seq")? {
            last_write = last_write.max(seq);
        }
    }
    let test: Option<String> = sqlx::query_scalar(include_str!("file_starts/test.sql"))
        .bind(run)
        .bind(seq)
        .bind(last_write)
        .fetch_optional(&mut **tx)
        .await?;
    source.last_test = test
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(|_| Problem::Internal)?;
    if versions.is_empty() {
        return Ok(source.refuse("no_files", "This run wrote no file."));
    }
    let mut hash = Context::new(&SHA256);
    hash.update(
        format!("aicos file-start v1\nsource {run}\nterminal {seq}\nbase {base}\n").as_bytes(),
    );
    let mut total = 0i64;
    let mut mismatch = false;
    for v in versions {
        let path: &str = v.try_get("path")?;
        let Some(sha) = v
            .try_get::<Option<&str>, _>("sha256")?
            .filter(|s| !s.is_empty())
        else {
            return Ok(missing(source));
        };
        let deleted: bool = v.try_get("deleted")?;
        let bytes = if deleted {
            if !sha.strip_prefix("sha256:").is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            }) {
                return Ok(missing(source));
            }
            0
        } else {
            let Some(size) = v.try_get::<Option<i32>, _>("bytes")? else {
                return Ok(missing(source));
            };
            mismatch |= !v.try_get::<bool, _>("verified")?;
            size
        };
        let mut file = json!({"path":path,"sha256":sha,"bytes":bytes});
        if deleted {
            file["deleted"] = json!(true);
        }
        file["writes"] = json!(v.try_get::<i64, _>("writes")?);
        file["lastSeq"] = json!(v.try_get::<Option<i32>, _>("seq")?);
        source.files.push(file);
        total += i64::from(bytes);
        hash.update(path.as_bytes());
        hash.update(&[0]);
        if deleted {
            hash.update(b"absent ");
        }
        hash.update(sha.as_bytes());
        hash.update(b"\n");
    }
    source.total_bytes = total;
    if mismatch {
        return Ok(source.refuse(
            "digest_mismatch",
            "The stored content of a final file of this run does not match its recorded digest.",
        ));
    }
    if source.files.len() > 200 || total > 4 * 1024 * 1024 {
        return Ok(source.refuse(
            "too_large",
            "This run changed more than 200 files or 4 MB, more than a run may start from.",
        ));
    }
    source.manifest_digest = Some(format!("sha256:{}", hex::encode(hash.finish().as_ref())));
    if source.repository_id.is_none()
        || source.repository_id.as_deref() != row.try_get::<Option<&str>, _>("task_repo")?
    {
        return Ok(source.refuse("repository_changed","The task’s repository is not the one this run worked on, so its files cannot be applied there."));
    }
    source.eligible = true;
    Ok(source)
}

async fn facts(tx: &mut Tx, run: &str) -> Result<PgRow, Problem> {
    sqlx::query(include_str!("file_starts/facts.sql"))
        .bind(run)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(Problem::Missing)
}

async fn describe(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let row = facts(&mut ctx.tx, &run).await?;
        let task: String = row.try_get("task_id")?;
        let source = resolve(&mut ctx.tx, &run, row).await?;
        let raw: Option<String> = sqlx::query_scalar(include_str!("file_starts/inherited.sql"))
            .bind(&run)
            .fetch_optional(&mut *ctx.tx)
            .await?;
        let mut inherited: Option<Value> = raw
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|_| Problem::Internal)?;
        if let Some(files) = inherited.as_mut().and_then(|v| v["files"].as_array_mut()) {
            for file in files {
                if file["deleted"].is_null() {
                    file.as_object_mut()
                        .ok_or(Problem::Internal)?
                        .shift_remove("deleted");
                }
            }
        }
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"runId":run,"taskId":task,"source":source,"startedFrom":inherited}))
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|p| p.response(&id))
}

async fn attempts(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(task): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result=async {
        let mut ctx=scope(&app,&headers,None,"run.read").await?;
        let task=uuid_param("taskId",&task)?;
        let fields=query::fields(raw.as_deref().unwrap_or(""));
        let mut errors=vec![];
        let cursor=query::cursor_field(&fields,&mut errors);
        let limit=query::integer(&fields,"limit",5,1,Some(10),&mut errors);
        input::check_keys(&fields,&["cursor","limit"],&mut errors);
        if !errors.is_empty(){return Err(input::invalid(errors));}
        let (us,id)=query::time_id_cursor(cursor)?;
        sqlx::query("SELECT 1 FROM tasks WHERE id=$1::text::uuid").bind(&task).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        let rows=sqlx::query(include_str!("file_starts/attempts.sql")).bind(&task).bind(us).bind(id).bind(limit+1).fetch_all(&mut *ctx.tx).await?;
        let mut items=Vec::new();
        for row in rows.iter().take(limit as usize){
            let run:&str=row.try_get("id")?;
            let facts=facts(&mut ctx.tx,run).await?;
            let s=resolve(&mut ctx.tx,run,facts).await?;
            items.push(json!({"runId":run,"agentId":row.try_get::<&str,_>("agent_id")?,"agentName":row.try_get::<&str,_>("name")?,
                "state":row.try_get::<&str,_>("state")?,"createdAt":row.try_get::<&str,_>("created")?,"endedAt":row.try_get::<Option<&str>,_>("ended")?,
                "latest":row.try_get::<bool,_>("latest")?,"eligible":s.eligible,"refusal":s.refusal,"terminalType":s.terminal.as_ref().map(|t|&t["type"]),
                "baseSha":s.base_sha,"fileCount":s.files.len(),"totalBytes":s.total_bytes,"lastTest":s.last_test}));
        }
        let next=if rows.len()>limit as usize {let last=&rows[limit as usize-1]; Some(format!("{}.{}",last.try_get::<&str,_>("us")?,last.try_get::<&str,_>("id")?))} else { None };
        ctx.tx.commit().await?;
        Ok(Entity(json!({"taskId":task,"items":items,"next":next})).into_response())
    }.await;
    result.unwrap_or_else(|p: Problem| p.response(&id))
}
async fn continuation(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(run): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "run.read").await?;
        let run = uuid_param("runId", &run)?;
        let raw: String = sqlx::query_scalar(include_str!("file_starts/continuation.sql"))
            .bind(run)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(serde_json::from_str(&raw).map_err(|_| Problem::Internal)?).into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|p| p.response(&id))
}
