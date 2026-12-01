use super::{
    RunActivities, brief, catalog, model, pool_compat, rejected,
    workspace::{emit, run, s, target},
};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

const RUNTIME_VERSION: &str = "@aicos/agent-runtime@0.1.0";
pub(super) const WORKSPACE: &[&str] = &[
    "workspace_list",
    "workspace_read",
    "workspace_write",
    "run_tests",
];

impl RunActivities {
    pub(super) async fn begin_run(&self, token: &str) -> Result<Value, ActivityError> {
        let scope = self.envelope(token)?;
        let mut tx = self.transaction(&scope).await?;
        let r = run(&mut tx, &scope).await?;
        let company = s(&r, "company_id");
        let routes = model::routes(&r);
        let grants = r["effective_tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut out = json!({"limits":r["limits"],"effectiveTools":grants,"modelRoutes":routes,"terminal":true,"tools":[],"messages":[],"nextSeq":0,"coding":false,"taskTitle":""});
        if !matches!(s(&r, "state"), "queued" | "running") {
            return Ok(out);
        }
        if !r["cancel_requested_at"].is_null() {
            return Err(rejected(
                "RunCancelRequested",
                "run_cancel_requested: cancellation of this run was requested; no further effect is authorized",
            ));
        }
        let persona = brief::persona(&mut tx, &r).await?;
        let task = sqlx::query_scalar::<_, Value>(
            "SELECT to_jsonb(t) FROM tasks t WHERE id=$1::text::uuid",
        )
        .bind(s(&r, "task_id"))
        .fetch_one(&mut *tx)
        .await?;
        let coding = task["repository_id"].is_string()
            && grants.iter().any(|t| WORKSPACE.contains(&t.as_str()));
        if coding {
            target(&mut tx, &task["repository_id"], &r).await?;
        }
        let mut pool = None;
        let mut versions = vec![];
        let adapter = if r["worker_pool_id"].is_string() {
            let (_, id) = self.require_pool(&mut tx, &scope).await?;
            pool = Some(
                sqlx::query_scalar::<_, String>(
                    "SELECT task_queue FROM worker_pools WHERE id=$1::text::uuid",
                )
                .bind(&id)
                .fetch_one(&mut *tx)
                .await?,
            );
            versions=sqlx::query_scalar::<_,String>("SELECT version FROM worker_pool_versions WHERE pool_id=$1::text::uuid AND last_seen_at>now()-interval '120 seconds'").bind(&id).fetch_all(&mut *tx).await?;
            "private-pool".to_owned()
        } else {
            let m = self
                .model_target(&mut tx, &scope, company, &routes[0])
                .await?;
            s(&m.adapter.adapter(), "id").to_owned()
        };
        let deadline = if r["state"] == "queued" {
            sqlx::query_scalar::<_,Option<i64>>("UPDATE agent_runs SET state='running',started_at=now(),adapter_id=$2,adapter_version=$3 WHERE id=$1::text::uuid RETURNING floor(extract(epoch from deadline_at)*1000)::bigint").bind(&scope.run_id).bind(adapter).bind(RUNTIME_VERSION).fetch_one(&mut *tx).await?
        } else {
            r["deadline_at"]
                .as_str()
                .map(chrono::DateTime::parse_from_rfc3339)
                .transpose()?
                .map(|d| d.timestamp_millis())
        };
        let has = |f: &str| {
            pool.is_none()
                || versions
                    .iter()
                    .any(|v| pool_compat::supports(v, f) == Some(true))
        };
        let granted = |g: &str| grants.iter().any(|v| v == g);
        if r["publish_only_if_green"] == true && !has("publish_only_if_green") {
            return Err(rejected(
                "PoolWorkerOutdated",
                format!(
                    "publish_gate_unavailable: this run publishes only if its final tests pass, and no worker of its private pool that can withhold a failing publication ({} or later) is online; nothing was started. Upgrade the private worker, or start the run without the option.",
                    pool_compat::release(&["publish_only_if_green"])
                ),
            ));
        }
        if r["repository_change_required"] == true && coding && !has("require_change") {
            return Err(rejected(
                "PoolWorkerOutdated",
                format!(
                    "repository_change_unavailable: this run must change its repository, and no worker of its private pool that can check a publication for a net change ({} or later) is online; nothing was started. Upgrade the private worker, or start the run without the option.",
                    pool_compat::release(&["require_change"])
                ),
            ));
        }
        let edit = coding && granted("workspace_write") && has("workspace_edit");
        let guarded = coding && granted("workspace_write") && has("write_precondition");
        let read = coding && granted("workspace_read");
        let tools = [
            (edit, "workspace_edit"),
            (read && has("workspace_search"), "workspace_search"),
            (read && has("workspace_children"), "workspace_children"),
            (guarded && has("workspace_delete"), "workspace_delete"),
        ]
        .into_iter()
        .filter_map(|(ok, id)| ok.then_some(id))
        .collect::<Vec<_>>();
        let features = [
            (edit && read && has("read_revision"), "read_revision"),
            (guarded, "write_precondition"),
            (
                coding && pool.is_some() && has("compact_recovery"),
                "compact_recovery",
            ),
        ]
        .into_iter()
        .filter_map(|(ok, id)| ok.then_some(id))
        .collect::<Vec<_>>();
        let mut payload = json!({"agentVersion":r["agent_version"],"modelRoute":routes[0],"modelRoutes":routes,"routing":r["routing"],"adapterVersion":RUNTIME_VERSION,"tools":grants});
        if let Some(p) = &pool {
            payload["workerPool"] = json!(p);
        }
        if !tools.is_empty() {
            payload["offeredTools"] = json!(tools);
        }
        if !features.is_empty() {
            payload["offeredFeatures"] = json!(features);
        }
        emit(&mut tx, &scope, company, 1, "RUN_STARTED", &payload).await?;
        let offers=sqlx::query_scalar::<_,Value>("SELECT payload FROM run_events WHERE run_id=$1::text::uuid AND seq=1 AND type='RUN_STARTED'").bind(&scope.run_id).fetch_optional(&mut *tx).await?.unwrap_or_default();
        let (tools, names) = catalog::offered(&mut tx, company, &grants, &offers).await?;
        let brief = brief::brief(&mut tx, &r, &task).await?;
        let message = brief::task_message(&mut tx, &scope, &r, &brief).await?;
        out["terminal"] = json!(false);
        out["tools"] = json!(tools);
        out["messages"] = json!([{"role":"system","content":brief::system(&persona,&names)},{"role":"user","content":message}]);
        out["nextSeq"] = json!(2);
        out["coding"] = json!(coding);
        out["taskTitle"] = brief["title"].clone();
        out["pool"] = json!(pool.map(|p| json!({"taskQueue":p,"workspaceTools":WORKSPACE})));
        out["deadlineAt"] = json!(deadline);
        if r["test_repair"] == true {
            out["testRepair"] = json!(true)
        }
        if coding && r["repository_change_required"] == true {
            out["requireChange"] = json!(true)
        }
        tx.commit().await?;
        Ok(out)
    }
}
