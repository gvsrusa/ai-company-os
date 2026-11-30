use super::*;

pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Response {
    let result: Result<_, Problem> = async {
        let mut ctx = scope(&app, &headers, None, "catalog.read").await?;
        let key = uuid_param("deploymentId", &key)?;
        let body = view(&mut ctx.tx, &key).await?;
        ctx.tx.commit().await?;
        Ok(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|p| p.response(&id))
}

pub(super) fn summary(status: &str, checks: &[Value]) -> Value {
    let latest = checks
        .iter()
        .filter(|c| c["correctedById"].is_null())
        .max_by_key(|c| {
            (
                c["observedAt"].as_str(),
                c["createdAt"].as_str(),
                c["id"].as_str(),
            )
        });
    let reason = match (status, latest) {
        ("failed", _) => "The deployment failed, so it never went live to be verified.".into(),
        ("succeeded" | "rolled_back", None) => {
            "No post-release check is recorded. A succeeded deployment is not treated as verified."
                .into()
        }
        ("succeeded" | "rolled_back", Some(c)) => {
            let outcome = c["outcome"].as_str().unwrap_or_default();
            if c["reliesOnWithdrawnLinkIds"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
            {
                format!(
                    "The latest post-release check ({outcome}) relied on a withdrawn link, so it no longer decides; record a correction of it."
                )
            } else {
                return json!({"status":outcome,"checkId":c["id"],"observedAt":c["observedAt"],"reason":if outcome=="verified"{"The latest post-release check verified this deployment."}else{"The latest post-release check failed."}});
            }
        }
        _ => "The deployment has not finished, so there is nothing to verify yet.".into(),
    };
    json!({"status":"unknown","checkId":null,"observedAt":null,"reason":reason})
}

async fn documents(tx: &mut Tx, sql: &'static str, key: &str) -> Result<Vec<Value>, Problem> {
    docs(
        sqlx::query_scalar(sql)
            .bind(key)
            .fetch_all(&mut **tx)
            .await?,
    )
}

async fn recovery(
    tx: &mut Tx,
    key: &str,
    check: &Value,
    env: &str,
    live: bool,
) -> Result<Value, Problem> {
    let responses = check["responses"].as_array().ok_or(Problem::Internal)?;
    let active: Vec<_> = responses.iter().filter(|r| r["active"] == true).collect();
    let open = active.iter().any(|r| r["kind"] == "rollback");
    let in_hand = active.iter().any(|r| {
        r["kind"] == "remediation_task"
            || r["rollback"]["status"] != "requested"
            || !r["rollback"]["approvalRequestId"].is_null()
    });
    let (state, reason) = if in_hand {
        ("in_hand", "A recovery action answers the failed check.")
    } else if open {
        (
            "rollback_unapproved",
            "A rollback is requested, but nobody has asked for its promotion approval yet.",
        )
    } else {
        (
            "needed",
            "The latest post-release check failed and nothing answers it yet: link a remediation task or request a rollback.",
        )
    };
    let mut candidates = rollback_targets(tx, key).await?;
    let (targets, unavailable) = if !live {
        (
            json!([]),
            json!(format!(
                "A later deployment is live in {env}; only the live deployment can be rolled back."
            )),
        )
    } else if open {
        (
            json!([]),
            json!("A rollback from this check is already requested."),
        )
    } else {
        (candidates["items"].take(), candidates["unavailable"].take())
    };
    let taken: Vec<_> = active
        .iter()
        .filter_map(|r| r["task"]["id"].as_str())
        .collect();
    let tasks = docs(
        sqlx::query_scalar(include_str!("verification_tasks.sql"))
            .bind(key)
            .bind(taken)
            .fetch_all(&mut **tx)
            .await?,
    )?;
    Ok(
        json!({"checkId":check["id"],"state":state,"reason":reason,"rollbackTargets":targets,"liveBuild":candidates["replaces"]["build"],"rollbackUnavailable":unavailable,"taskCandidates":tasks}),
    )
}

pub(super) async fn rollback_targets(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let doc: String = sqlx::query_scalar(include_str!("restore_candidates.sql"))
        .bind(key)
        .bind(true)
        .fetch_one(&mut **tx)
        .await?;
    serde_json::from_str(&doc).map_err(|_| Problem::Internal)
}

pub(in crate::resources) async fn checks(tx: &mut Tx, key: &str) -> Result<Vec<Value>, Problem> {
    documents(tx, include_str!("verification_checks.sql"), key).await
}

pub(super) async fn view(tx: &mut Tx, key: &str) -> Result<Value, Problem> {
    let row=sqlx::query("SELECT d.status,d.environment,(d.status='succeeded' AND d.finished_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM deployments newer WHERE newer.application_id=d.application_id AND newer.environment=d.environment AND newer.status='succeeded'
        AND newer.id<>d.id AND newer.finished_at>date_trunc('milliseconds',d.finished_at))) AS live FROM deployments d WHERE d.id=$1::text::uuid")
        .bind(key).fetch_optional(&mut **tx).await?.ok_or(Problem::Missing)?;
    let links = documents(tx, include_str!("verification_links.sql"), key).await?;
    let checks = checks(tx, key).await?;
    let status: &str = row.try_get("status")?;
    let summary = summary(status, &checks);
    let recovery = if status == "succeeded" && summary["status"] == "failed" {
        let check = checks
            .iter()
            .find(|c| c["id"] == summary["checkId"])
            .ok_or(Problem::Internal)?;
        recovery(
            tx,
            key,
            check,
            row.try_get("environment")?,
            row.try_get("live")?,
        )
        .await?
    } else {
        Value::Null
    };
    let nearby = documents(tx, include_str!("verification_nearby.sql"), key)
        .await?
        .pop()
        .ok_or(Problem::Missing)?;
    Ok(
        json!({"deploymentId":key,"summary":summary,"recovery":recovery,"links":links,"checks":checks,"nearbySignals":nearby}),
    )
}
