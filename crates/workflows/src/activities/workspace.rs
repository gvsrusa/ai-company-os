use super::{RunActivities, Tx, rejected};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};
use temporalio_sdk::activities::ActivityError;

pub(super) fn dir(scope: &WorkEnvelope) -> std::path::PathBuf {
    std::env::temp_dir()
        .join("aicos-workspaces")
        .join(&scope.run_id)
}

type Result<T> = std::result::Result<T, ActivityError>;
fn invalid(message: String) -> ActivityError {
    rejected(
        "WorkspaceRecordInvalid",
        format!(
            "{message}; the working copy cannot be reproduced from the run's records, so nothing was tested or published"
        ),
    )
}

pub(super) async fn run(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Value> {
    sqlx::query_scalar("SELECT to_jsonb(r) FROM agent_runs r WHERE id=$1::text::uuid")
        .bind(&scope.run_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| rejected("RunNotFound", "run not found for this envelope"))
}
pub(super) fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

pub(super) async fn prepared(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Value> {
    Ok(sqlx::query_scalar("SELECT payload FROM run_events WHERE run_id=$1::text::uuid AND type='WORKSPACE_PREPARED' ORDER BY seq LIMIT 1")
       .bind(&scope.run_id).fetch_optional(&mut **tx).await?.unwrap_or_default())
}

pub(super) async fn emit(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    company: &str,
    seq: i32,
    name: &str,
    payload: &Value,
) -> Result<()> {
    sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6) ON CONFLICT(tenant_id,run_id,seq) DO NOTHING")
      .bind(&scope.tenant_id).bind(company).bind(&scope.run_id).bind(seq).bind(name).bind(payload).execute(&mut **tx).await?;
    Ok(())
}
pub(super) fn seq(input: &Value) -> Result<i32> {
    input["seq"]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .ok_or_else(|| rejected("EnvelopeRejected", "an event sequence is required"))
}

pub(super) async fn target(tx: &mut Tx, repo_id: &Value, run: &Value) -> Result<Value> {
    let Some(id) = repo_id.as_str() else {
        return Ok(Value::Null);
    };
    let row=sqlx::query_scalar::<_,Value>("SELECT jsonb_build_object('id',r.id,'connection',r.connection_id,'owner',r.owner_name,'name',r.repo_name,'credentialRef',c.credential_ref) FROM repositories r JOIN connections c ON c.id=r.connection_id WHERE r.id=$1::text::uuid AND r.verification_status='verified' AND c.status='active' AND coalesce(c.credential_ref,'')<>''")
        .bind(id).fetch_optional(&mut **tx).await?.ok_or_else(||rejected("RepositoryNotReady","the task repository is not verified through an active GitHub connection"))?;
    if !run["authz_ctx"]["connectionIds"]
        .as_array()
        .is_some_and(|ids| ids.contains(&row["connection"]))
    {
        return Err(rejected(
            "RepositoryNotReady",
            "the repository's connection is not in this run's authorization context",
        ));
    }
    Ok(row)
}
pub(super) fn pool_credential(cred: &str) -> Result<()> {
    if cred.strip_prefix("vault:").is_some_and(|v| {
        (3..=64).contains(&v.len())
            && v.as_bytes()[0].is_ascii_uppercase()
            && v.bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
    }) {
        return Err(rejected(
            "SecretUnavailable",
            format!(
                "the credential {cred} is in the secret store, which private worker pools cannot use; give the pool an env: reference it resolves itself"
            ),
        ));
    }
    Ok(())
}
pub(super) fn pool_repo(scope: &WorkEnvelope, target: &Value) -> Result<Value> {
    let cred = s(target, "credentialRef");
    pool_credential(cred)?;
    Ok(
        json!({"tenantId":scope.tenant_id,"runId":scope.run_id,"owner":target["owner"],"name":target["name"],"credentialRef":cred}),
    )
}
pub(super) async fn continuation(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Value> {
    Ok(sqlx::query_scalar("SELECT jsonb_build_object('pullRequestId',c.pull_request_id,'repositoryId',c.repository_id,'number',c.pr_number,'headSha',c.head_sha,'baseBranch',c.base_branch,'baseSha',c.base_sha) FROM agent_runs r JOIN rework_continuations c ON c.tenant_id=r.tenant_id AND c.transition_id=r.feedback_transition_id WHERE r.id=$1::text::uuid")
       .bind(&scope.run_id).fetch_optional(&mut **tx).await?.unwrap_or_default())
}
pub(super) async fn pin(tx: &mut Tx, scope: &WorkEnvelope, run: &Value) -> Result<Value> {
    if run["baseline_check_id"].is_string() && run["baseline_sha"].is_string() {
        return Ok(
            json!({"testedBaseline":{"checkId":run["baseline_check_id"],"sha":run["baseline_sha"]}}),
        );
    }
    Ok(sqlx::query_scalar("SELECT jsonb_build_object('startsFrom',jsonb_build_object('runId',source_run_id,'terminalSeq',source_terminal_seq,'baseSha',base_sha,'manifestDigest',manifest_digest,'files',file_count)) FROM run_file_starts WHERE run_id=$1::text::uuid")
       .bind(&scope.run_id).fetch_optional(&mut **tx).await?.unwrap_or_default())
}
pub(super) fn pinned_sha(pin: &Value) -> &Value {
    pin["startsFrom"]
        .get("baseSha")
        .unwrap_or(&pin["testedBaseline"]["sha"])
}

fn write(row: &PgRow, inherited: bool) -> Result<Value> {
    let path = row.try_get::<Option<&str>, _>("path")?;
    let seq = row.try_get::<i32, _>("seq")?;
    if row.try_get::<bool, _>("deleted")? {
        let path = path
            .filter(|p| !p.is_empty())
            .ok_or_else(|| invalid(format!("the deletion recorded at #{seq} has no path")))?;
        return Ok(json!({"path":path,"content":null}));
    }
    let (path, expected) = path
        .zip(row.try_get::<Option<&str>, _>("sha256")?)
        .ok_or_else(|| {
            invalid(format!(
                "the write recorded at #{seq} has no path or content digest"
            ))
        })?;
    let prefix = if inherited { "inherited " } else { "write to " };
    let operation = format!("{prefix}{}", path.chars().take(120).collect::<String>());
    let bytes = row
        .try_get::<Option<&[u8]>, _>("bytes")?
        .ok_or_else(|| invalid(format!("the content of the {operation} is missing")))?;
    let hash = hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes));
    let digest = format!("sha256:{hash}");
    let content = std::str::from_utf8(bytes)
        .ok()
        .filter(|_| {
            digest == expected
                && row.try_get::<Option<&str>, _>("stored").ok().flatten() == Some(expected)
        })
        .ok_or_else(|| {
            invalid(format!(
                "the stored content of the {operation} does not match its digest"
            ))
        })?;
    Ok(json!({"path":path,"content":content}))
}

pub(super) async fn writes(
    tx: &mut Tx,
    scope: &WorkEnvelope,
    with_recorded: bool,
) -> Result<Vec<Value>> {
    let inherited=sqlx::query("SELECT f.path,f.sha256,f.deleted,f.ordinal::integer AS seq,a.bytes,a.sha256 AS stored FROM run_file_start_files f LEFT JOIN artifacts a ON a.id=f.artifact_id AND a.run_id=f.run_id WHERE f.run_id=$1::text::uuid ORDER BY f.ordinal")
        .bind(&scope.run_id).fetch_all(&mut **tx).await?;
    let mut values = inherited
        .iter()
        .map(|r| write(r, true))
        .collect::<Result<Vec<_>>>()?;
    if with_recorded {
        let rows=sqlx::query("SELECT e.seq,e.payload->>'path' AS path,e.payload->>'sha256' AS sha256,e.payload->>'tool'='workspace_delete' AS deleted,a.bytes,a.sha256 AS stored FROM run_events e LEFT JOIN artifacts a ON e.payload->>'tool'<>'workspace_delete' AND a.id=(e.payload->>'artifactId')::uuid AND a.run_id=e.run_id WHERE e.run_id=$1::text::uuid AND e.type='TOOL_SUCCEEDED' AND e.payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete') ORDER BY e.seq")
           .bind(&scope.run_id).fetch_all(&mut **tx).await?;
        for row in rows {
            values.push(write(&row, false)?)
        }
    }
    Ok(values)
}
fn valid_sha(v: &Value, len: usize, prefix: &str) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix(prefix))
        .is_some_and(|s| {
            s.len() == len
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}
fn valid_prepared(v: &Value) -> Result<()> {
    let issue = if !valid_sha(&v["baseSha"], 40, "") {
        Some("baseSha: expected a 40-character lowercase commit")
    } else if !v["defaultBranch"]
        .as_str()
        .is_some_and(|s| (1..=255).contains(&s.encode_utf16().count()))
    {
        Some("defaultBranch: expected a branch name")
    } else if !v["files"]
        .as_i64()
        .is_some_and(|n| (0..=100_000_000).contains(&n))
    {
        Some("files: invalid file count")
    } else if !valid_sha(&v["tarballSha256"], 64, "sha256:") {
        Some("tarballSha256: invalid archive digest")
    } else if !v.as_object().is_some_and(|o| o.len() == 4) {
        Some("(root): unrecognized workspace result key")
    } else {
        None
    };
    match issue {
        Some(issue) => Err(rejected(
            "PoolResultInvalid",
            format!("the private worker returned an invalid workspace result ({issue})"),
        )),
        None => Ok(()),
    }
}
impl RunActivities {
    pub(super) async fn workspace_plan(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        self.require_pool(&mut tx, &scope).await?;
        let task_repo = sqlx::query_scalar::<_, Option<String>>(
            "SELECT repository_id::text FROM tasks WHERE id=$1::text::uuid",
        )
        .bind(s(&r, "task_id"))
        .fetch_one(&mut *tx)
        .await?;
        let target = target(&mut tx, &json!(task_repo), &r).await?;
        if target.is_null() {
            return Err(rejected(
                "RepositoryNotReady",
                "this task has no repository",
            ));
        }
        let prior = prepared(&mut tx, &scope).await?;
        let cont = if prior.is_null() {
            continuation(&mut tx, &scope).await?
        } else {
            Value::Null
        };
        if !cont.is_null() && cont["repositoryId"] != target["id"] {
            return Err(rejected(
                "ContinuationRefused",
                format!(
                    "pull request #{} is not in the task's repository {}/{}. Send the task back again to start from the default branch or another pull request.",
                    cont["number"],
                    s(&target, "owner"),
                    s(&target, "name")
                ),
            ));
        }
        let baseline = if prior.is_null() && cont.is_null() {
            pin(&mut tx, &scope, &r).await?
        } else {
            Value::Null
        };
        let result = json!({"repo":pool_repo(&scope,&target)?,"baseSha":prior.get("baseSha").unwrap_or_else(||pinned_sha(&baseline)),
            "writes":writes(&mut tx,&scope,!prior.is_null()).await?,"continuation":if cont.is_null(){Value::Null}else{json!({"number":cont["number"],"headSha":cont["headSha"]})}});
        tx.commit().await?;
        Ok(result)
    }
    pub(super) async fn workspace_prepared(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let mut payload = input["result"].clone();
        valid_prepared(&payload)?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let prior = prepared(&mut tx, &scope).await?;
        if !prior.is_null() {
            return Ok(json!({"baseSha":prior["baseSha"]}));
        }
        let mut cont = continuation(&mut tx, &scope).await?;
        let base = s(&payload, "baseSha").to_owned();
        payload["branch"] = json!(format!("aicos/run-{}", scope.run_id));
        if !cont.is_null() {
            let head = s(&cont, "headSha");
            if base != head {
                return Err(rejected(
                    "PoolResultInvalid",
                    format!(
                        "the private worker prepared {}, not the reviewed head {} of pull request #{}",
                        &base[..12],
                        &head[..12],
                        cont["number"]
                    ),
                ));
            }
            payload["defaultBranch"] = cont["baseBranch"].clone();
            cont.as_object_mut().unwrap().remove("repositoryId");
            payload["continuation"] = cont;
        } else {
            let baseline = pin(&mut tx, &scope, &r).await?;
            if let Some(sha) = pinned_sha(&baseline).as_str()
                && sha != base
            {
                return Err(rejected(
                    "PoolResultInvalid",
                    format!(
                        "the private worker prepared {}, not the tested baseline {}",
                        &base[..12],
                        sha.chars().take(12).collect::<String>()
                    ),
                ));
            }
            if let Some(item) = baseline.as_object() {
                payload.as_object_mut().unwrap().extend(item.clone());
            }
        }
        payload["workerPool"] = json!(true);
        emit(
            &mut tx,
            &scope,
            s(&r, "company_id"),
            seq(&input)?,
            "WORKSPACE_PREPARED",
            &payload,
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"baseSha":base}))
    }
}

pub(super) async fn history(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Vec<Value>> {
    let rows=sqlx::query_as::<_,(Option<String>,Option<String>,bool)>(
       "SELECT path,sha256,deleted FROM (SELECT 0 k,ordinal n,path,sha256,deleted FROM run_file_start_files WHERE run_id=$1::text::uuid UNION ALL
        SELECT 1 k,seq n,payload->>'path',payload->>'sha256',payload->>'tool'='workspace_delete' FROM run_events WHERE run_id=$1::text::uuid AND type='TOOL_SUCCEEDED' AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')) h ORDER BY k,n"
    ).bind(&scope.run_id).fetch_all(&mut **tx).await?;
    rows.into_iter()
        .map(|(path, digest, deleted)| {
            if deleted {
                let path = path
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| invalid("a recorded deletion has no path".into()))?;
                Ok(json!({"path":path,"sha256":null}))
            } else {
                let (path, digest) = path.zip(digest).ok_or_else(|| {
                    invalid("a recorded write has no path or content digest".into())
                })?;
                Ok(json!({"path":path,"sha256":digest}))
            }
        })
        .collect()
}
fn committed_from(base: &str, history: &[Value]) -> String {
    let mut state = aicos_worker_execution::state::initial(base);
    for op in history {
        state = aicos_worker_execution::state::next(&state, s(op, "path"), op["sha256"].as_str());
    }
    state
}
pub(super) async fn committed(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Option<String>> {
    let p = prepared(tx, scope).await?;
    if p.is_null() {
        return Ok(None);
    }
    Ok(Some(committed_from(
        s(&p, "baseSha"),
        &history(tx, scope).await?,
    )))
}
fn provider(e: aicos_worker_execution::JobError) -> ActivityError {
    if e.retryable {
        return ActivityError::application(
            temporalio_common::error::ApplicationFailure::builder(e.message)
                .type_name("ProviderUnavailable".into())
                .build(),
        );
    }
    rejected(e.kind, e.message)
}
async fn token(
    host: &RunActivities,
    tx: &mut Tx,
    scope: &WorkEnvelope,
    t: &Value,
) -> Result<String> {
    let company = sqlx::query_scalar::<_, String>(
        "SELECT company_id::text FROM agent_runs WHERE id=$1::text::uuid",
    )
    .bind(&scope.run_id)
    .fetch_one(&mut **tx)
    .await?;
    super::credentials::resolve(host, tx, scope, &company, s(t, "credentialRef"))
        .await?
        .map_err(|m| rejected("SecretUnavailable", m))
}
pub(super) async fn ensure(
    host: &RunActivities,
    tx: &mut Tx,
    scope: &WorkEnvelope,
    t: &Value,
    p: &Value,
) -> Result<String> {
    use aicos_worker_execution::{Mutations, repository::Repository, state};
    let root = dir(scope);
    let base = s(p, "baseSha");
    let state = committed_from(base, &history(tx, scope).await?);
    if state::current(&root, &state).map_err(provider)? {
        return Ok(state);
    }
    let ops = writes(tx, scope, true).await?;
    let tar = if let Some(bytes) = state::cached(&root, base, p["tarballSha256"].as_str()) {
        bytes
    } else {
        let cancel = tokio_util::sync::CancellationToken::new();
        let mutations = Mutations::default();
        let repo = Repository::new(
            &host.http,
            s(t, "owner"),
            s(t, "name"),
            token(host, tx, scope, t).await?,
            &cancel,
            &mutations,
        )
        .map_err(provider)?;
        let bytes = repo.archive(base).await.map_err(provider)?;
        // The provider can repackage the same pinned Git commit with different archive bytes.
        state::cache(&root, base, &bytes).map_err(provider)?;
        bytes
    };
    state::materialize(&root, base, &tar, &ops, None, Some(&state))
        .map_err(|e| invalid(e.message))?;
    Ok(state)
}

impl RunActivities {
    pub(super) async fn prepare(
        &self,
        _ctx: &temporalio_sdk::activities::ActivityContext,
        input: Value,
    ) -> Result<Value> {
        use aicos_worker_execution::{Mutations, filesystem, repository::Repository, state};
        let scope = self.envelope(s(&input, "token"))?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let id = sqlx::query_scalar::<_, Option<String>>(
            "SELECT repository_id::text FROM tasks WHERE id=$1::text::uuid",
        )
        .bind(s(&r, "task_id"))
        .fetch_one(&mut *tx)
        .await?;
        let t = target(&mut tx, &json!(id), &r).await?;
        if t.is_null() {
            return Err(rejected(
                "RepositoryNotReady",
                "this task has no repository",
            ));
        }
        let p = prepared(&mut tx, &scope).await?;
        if !p.is_null() {
            ensure(self, &mut tx, &scope, &t, &p).await?;
            tx.commit().await?;
            return Ok(json!({"baseSha":p["baseSha"]}));
        }
        let mut cont = continuation(&mut tx, &scope).await?;
        let refused = |msg: String| {
            rejected(
                "ContinuationRefused",
                format!(
                    "{msg}. Send the task back again to start from the default branch or another pull request."
                ),
            )
        };
        if !cont.is_null() && cont["repositoryId"] != t["id"] {
            return Err(refused(format!(
                "pull request #{} is not in the task's repository {}/{}",
                cont["number"],
                s(&t, "owner"),
                s(&t, "name")
            )));
        }
        let pin = if cont.is_null() {
            pin(&mut tx, &scope, &r).await?
        } else {
            Value::Null
        };
        let cancel = tokio_util::sync::CancellationToken::new();
        let mutations = Mutations::default();
        let repo = Repository::new(
            &self.http,
            s(&t, "owner"),
            s(&t, "name"),
            token(self, &mut tx, &scope, &t).await?,
            &cancel,
            &mutations,
        )
        .map_err(provider)?;
        let (mut branch, head) = repo.info().await.map_err(provider)?;
        let mut base = pinned_sha(&pin).as_str().unwrap_or(&head).to_owned();
        if !cont.is_null() {
            let number = cont["number"].as_u64().unwrap_or(0);
            let pr = repo.pull(number).await.map_err(provider)?;
            if pr["state"] != "open" {
                return Err(refused(format!(
                    "pull request #{number} is {}; a rework continues only from an open pull request",
                    s(&pr, "state")
                )));
            }
            let reviewed = s(&cont, "headSha");
            let live = s(&pr["head"], "sha");
            if live != reviewed {
                return Err(refused(format!(
                    "pull request #{number} moved from the reviewed head {} to {}",
                    reviewed.chars().take(12).collect::<String>(),
                    live.chars().take(12).collect::<String>()
                )));
            }
            base = reviewed.into();
            branch = s(&cont, "baseBranch").into();
        }
        let tar=repo.archive(&base).await.map_err(|e|{
            if e.retryable||pin.is_null(){return provider(e);}
            let prefix=base.chars().take(12).collect::<String>();let why=e.message;
            rejected("BaselineUnavailable",if pin.get("startsFrom").is_some(){format!("the base commit {prefix} of the attempt this run starts from could not be prepared ({why}); no model was called. Start a clean run instead")}else{format!("the tested baseline {prefix} could not be prepared ({why}); no model was called. Start again without the tested baseline, or check the current head")})
        })?;
        let path = dir(&scope);
        // ADR-0204: the verified manifest of the files the base archive installed.
        let manifest = state::materialize(&path, &base, &tar, &[], None, None).map_err(provider)?;
        state::cache(&path, &base, &tar).map_err(provider)?;
        let count = filesystem::files(&path, ".", usize::MAX)
            .map_err(provider)?
            .len();
        let digest = format!(
            "sha256:{}",
            hex::encode(ring::digest::digest(&ring::digest::SHA256, &tar))
        );
        let mut payload = json!({"baseSha":base,"defaultBranch":branch,"files":count,"tarballSha256":digest,"manifestSha256":manifest.digest,"branch":format!("aicos/run-{}",scope.run_id)});
        if let Some(o) = cont.as_object_mut() {
            o.remove("repositoryId");
            payload["continuation"] = cont;
        }
        if let Some(o) = pin.as_object() {
            payload.as_object_mut().unwrap().extend(o.clone());
        }
        emit(
            &mut tx,
            &scope,
            s(&r, "company_id"),
            seq(&input)?,
            "WORKSPACE_PREPARED",
            &payload,
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"baseSha":base}))
    }
    pub(super) async fn recovery(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let sequence = seq(&input)?;
        if !r["cancel_requested_at"].is_null() {
            return Err(rejected(
                "RunCancelRequested",
                "run_cancel_requested: cancellation of this run was requested; no further effect is authorized",
            ));
        }
        let (_, pool) = self.require_pool(&mut tx, &scope).await?;
        let mut delegate = input["delegate"].clone();
        let name = s(&delegate, "name");
        let grant = super::catalog::grant(name);
        let allowed = r["effective_tools"]
            .as_array()
            .is_some_and(|a| a.iter().any(|g| g == grant))
            && super::start::WORKSPACE.contains(&grant);
        let effect:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM run_effect_authorizations WHERE run_id=$1::text::uuid AND kind='tool' AND seq=$2)").bind(&scope.run_id).bind(sequence).fetch_one(&mut *tx).await?;
        if !allowed || !effect {
            return Err(rejected(
                "EnvelopeRejected",
                format!(
                    "the {name} call at #{sequence} is not an authorized workspace operation of this run"
                ),
            ));
        }
        let p = prepared(&mut tx, &scope).await?;
        let history = history(&mut tx, &scope).await?;
        let base = s(&p, "baseSha");
        let state = committed_from(base, &history);
        if p.is_null() || delegate["workspaceState"] != state {
            return Err(rejected(
                "PoolResultInvalid",
                "the operation's workspace state is not the run's committed state",
            ));
        }
        let online=sqlx::query_scalar::<_,String>("SELECT version FROM worker_pool_versions WHERE pool_id=$1::text::uuid AND last_seen_at>now()-interval '120 seconds'").bind(pool).fetch_all(&mut *tx).await?;
        if !online
            .iter()
            .any(|v| super::pool_compat::supports(v, "workspace_recovery") != Some(false))
        {
            return Ok(json!({"legacy":true}));
        }
        let compact=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT FROM run_events WHERE run_id=$1::text::uuid AND seq=1 AND type='RUN_STARTED' AND (payload->'offeredFeatures') ? 'compact_recovery')").bind(&scope.run_id).fetch_one(&mut *tx).await?
            && online.iter().any(|v|super::pool_compat::supports(v,"compact_recovery")==Some(true));
        let writes = writes(&mut tx, &scope, true).await?;
        let mut recovery = json!({"baseSha":base,"tarballSha256":p["tarballSha256"]});
        if compact {
            let final_values = |items: &[Value]| {
                let mut entries = serde_json::Map::new();
                for i in items {
                    entries.insert(s(i, "path").to_owned(), i.clone());
                }
                entries.into_values().collect::<Vec<_>>()
            };
            recovery["files"] = json!(final_values(&writes));
            recovery["manifest"] = json!({"v":1,"baseSha":base,"state":state,"history":history,"files":final_values(&history)});
        } else {
            recovery["writes"] = json!(writes);
        }
        recovery["operation"] = json!({"seq":sequence});
        delegate["recovery"] = recovery;
        if aicos_js_json::stringify::ordinary(&delegate).len() > 1_048_576 {
            return Ok(json!({"legacy":true}));
        }
        tx.commit().await?;
        Ok(json!({"recovery":delegate}))
    }
}
