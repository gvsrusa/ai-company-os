use super::super::{
    RunActivities, Tx, catalog, pool_compat,
    publication::report,
    rejected, runtime_inventory,
    workspace::{self, s},
};
use super::{
    Output, ToolError, ToolResult, approval, authorize_effect, basic, integrations, knowledge,
    message,
    record::{self, Record},
    request, web_search,
};
use aicos_api_core::envelope::WorkEnvelope;
use serde_json::{Value, json};
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, ActivityError>;
async fn offers(tx: &mut Tx, scope: &WorkEnvelope) -> Result<Value> {
    Ok(sqlx::query_scalar("SELECT payload FROM run_events WHERE run_id=$1::text::uuid AND seq=1 AND type='RUN_STARTED'").bind(&scope.run_id).fetch_optional(&mut **tx).await?.unwrap_or_default())
}
/// Cowork 07d (migration 0223): for an MCP tool of a run a session turn started, the session's
/// effective set is checked again immediately before the invocation (session end, session subset
/// and its acknowledgement, active connection and discovery, company policy, employee grant, run
/// authority). Held until this transaction commits, its shared lock orders the call against a
/// concurrent deselection or end.
async fn session_mcp(tx: &mut Tx, name: &str) -> Result<Option<String>> {
    if !name.starts_with("mcp:") {
        return Ok(None);
    }
    let v: Value = sqlx::query_scalar("SELECT auth.cowork_session_mcp_invocation($1)")
        .bind(name)
        .fetch_one(&mut **tx)
        .await?;
    if v["applies"] != true || v["allowed"] == true {
        return Ok(None);
    }
    let why = match v["reason"].as_str().unwrap_or("") {
        "session_ended" => "the session's MCP configuration has ended",
        "deselected" => "it is deselected for this session",
        "backend_not_acknowledged" => "the session's current tool selection is not acknowledged",
        "connection_inactive" => "its connection is not active",
        "not_discovered" => "its server no longer offers it",
        "policy_denies" => "the company execution policy does not permit it",
        "not_granted" => "the AI employee is no longer granted it",
        _ => "this run is not authorized to use it",
    };
    Ok(Some(format!(
        "tool \"{name}\" is not available in this session: {why} ({})",
        v["reason"].as_str().unwrap_or("not_in_run")
    )))
}
fn decision(
    call: &Value,
    name: &str,
    grants: &Value,
    entry: Option<&Value>,
    offered: &Value,
    private: bool,
) -> Option<String> {
    if let Some(why) = call["invalid"].as_str().filter(|s| !s.is_empty()) {
        return Some(why.into());
    }
    let grant = catalog::grant(name);
    if !grants
        .as_array()
        .is_some_and(|a| a.iter().any(|g| g == grant))
    {
        return Some(format!("tool \"{grant}\" is not granted to this run"));
    }
    let spec = entry
        .map(|e| &e["spec"])
        .unwrap_or_else(|| &catalog::builtins()[grant]);
    if spec.is_null() {
        return Some(format!("tool \"{grant}\" is not in the tool catalog"));
    }
    if spec["risk"] == "high" && spec["approvalAction"].as_str().is_none() {
        return Some(format!(
            "tool \"{grant}\" is high-risk and has no approval path"
        ));
    }
    let alt = match name {
        "workspace_edit" => "; use workspace_write",
        "workspace_search" => "; use workspace_list and workspace_read",
        "workspace_children" => "; use workspace_list on a subdirectory",
        "workspace_delete" => "",
        _ => return None,
    };
    if record::feature(offered, name) {
        return None;
    }
    let why = if private {
        format!(
            ": no worker of its private pool that implements it ({} or later) was online when the run started",
            pool_compat::release(&[name])
        )
    } else {
        String::new()
    };
    Some(format!(
        "tool \"{name}\" is not offered on this run{why}{alt}"
    ))
}
struct Call<'a> {
    scope: &'a WorkEnvelope,
    run: &'a Value,
    offered: &'a Value,
    name: &'a str,
    args: &'a Value,
    seq: i32,
}
enum Response {
    Output(Output),
    Delegate(Value),
}
impl Call<'_> {
    fn company(&self) -> &str {
        s(self.run, "company_id")
    }
    async fn emit(&self, tx: &mut Tx, delta: i32, kind: &str, mut payload: Value) -> Result<()> {
        payload["tool"] = self.name.into();
        workspace::emit(
            tx,
            self.scope,
            self.company(),
            self.seq + delta,
            kind,
            &payload,
        )
        .await
    }
    async fn execute(
        &self,
        host: &RunActivities,
        ctx: &ActivityContext,
        tx: &mut Tx,
        entry: Option<&Value>,
    ) -> ToolResult<Response> {
        if self.name.starts_with("workspace_") || self.name == "run_tests" {
            return self.workspace(host, ctx, tx).await;
        }
        let result = if let Some(integ) = entry {
            integrations::execute(host, tx, self.scope, self.run, integ, self.args, self.seq)
                .await?
        } else {
            match self.name {
                "knowledge_search" => {
                    knowledge::run(tx, self.scope, self.company(), self.seq + 2, self.args).await?
                }
                "web_search" => {
                    web_search::run(host, tx, self.scope, self.run, self.args, self.seq).await?
                }
                "request_pull_request_merge" => {
                    approval::merge(tx, self.scope, self.run, self.args).await?
                }
                name => basic::execute(tx, self.scope, self.run, name, self.args).await?,
            }
        };
        Ok(Response::Output(result))
    }
    async fn workspace(
        &self,
        host: &RunActivities,
        ctx: &ActivityContext,
        tx: &mut Tx,
    ) -> ToolResult<Response> {
        let private = self.run["worker_pool_id"].is_string();
        if private {
            host.require_pool(tx, self.scope).await?;
        }
        let repository: Option<String> =
            sqlx::query_scalar("SELECT repository_id::text FROM tasks WHERE id=$1::text::uuid")
                .bind(s(self.run, "task_id"))
                .fetch_one(&mut **tx)
                .await?;
        let target = workspace::target(tx, &json!(repository), self.run).await?;
        if target.is_null() {
            return Err(ToolError::input("this task has no repository"));
        }
        let prepared = workspace::prepared(tx, self.scope).await?;
        if prepared.is_null() {
            return Err(ToolError::input("the working copy is not prepared"));
        }
        // Serialize retries of derived working-copy writes through transaction completion.
        if !private {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
                .bind(&self.scope.run_id)
                .execute(&mut **tx)
                .await?;
        }
        let state = if private {
            workspace::committed(tx, self.scope)
                .await?
                .ok_or_else(|| ToolError::input("the working copy is not prepared"))?
        } else {
            workspace::ensure(host, tx, self.scope, &target, &prepared).await?
        };
        let writes = workspace::writes(tx, self.scope, true).await?;
        let profile = report::profile(&self.run["test_profile"]);
        let repo = if private {
            workspace::pool_repo(self.scope, &target)?
        } else {
            json!({"runId":self.scope.run_id})
        };
        let record = Record {
            scope: self.scope,
            company: self.company(),
            state: &state,
            offers: self.offered,
            writes: &writes,
            profile: &profile,
            private,
        };
        let payload =
            request::build(tx, &record, self.run, &prepared, self.name, self.args, repo).await?;
        if private {
            return Ok(Response::Delegate(payload));
        }
        let dir = workspace::dir(self.scope);
        let result = if self.name == "run_tests" {
            // ADR-0204: a retired component refuses the job before any container starts.
            let retired = runtime_inventory::retirements(tx).await?;
            let cancel = CancellationToken::new();
            let sandbox =
                aicos_worker_execution::worktree::sandbox(&dir, &profile, &cancel, &retired);
            tokio::pin!(sandbox);
            let report = tokio::select! {r=&mut sandbox=>r,_=ctx.cancelled()=>{cancel.cancel();let _=sandbox.await;return Err(ActivityError::cancelled().into())}};
            let report = report.map_err(|e| ToolError::input(e.message))?;
            if let Some(refusal) = runtime_inventory::record(
                tx,
                self.scope,
                self.company(),
                self.seq,
                "platform",
                &report,
            )
            .await?
            {
                return Err(ToolError::input(refusal));
            }
            json!({"status":"tested","sandbox":report})
        } else {
            aicos_worker_execution::actions::run(&dir, &payload)
                .map_err(|e| ToolError::input(e.message))?
        };
        let data = record.apply(tx, self.name, self.args, &result).await?;
        Ok(Response::Output(data))
    }
    async fn record(&self, tx: &mut Tx, result: &Value) -> ToolResult<Response> {
        let state = workspace::committed(tx, self.scope)
            .await?
            .unwrap_or_default();
        let writes = workspace::writes(tx, self.scope, true).await?;
        let profile = report::profile(&self.run["test_profile"]);
        if self.name == "run_tests"
            && result["status"] == "tested"
            && let Some(refusal) = runtime_inventory::record(
                tx,
                self.scope,
                self.company(),
                self.seq,
                "pool",
                &result["sandbox"],
            )
            .await?
        {
            return Err(ToolError::input(refusal));
        }
        Ok(Response::Output(
            Record {
                scope: self.scope,
                company: self.company(),
                state: &state,
                offers: self.offered,
                writes: &writes,
                profile: &profile,
                private: true,
            }
            .apply(tx, self.name, self.args, result)
            .await?,
        ))
    }
    async fn finish(
        &self,
        mut tx: Tx,
        response: ToolResult<Response>,
        hosted_call: bool,
    ) -> Result<Value> {
        let mut reply = match response {
            Ok(Response::Delegate(delegate)) => json!({"content":"","delegate":delegate}),
            Ok(Response::Output(mut out)) => {
                out.extra["resultPreview"] = message::preview(&out.data.to_string()).into();
                self.emit(&mut tx, 2, "TOOL_SUCCEEDED", out.extra).await?;
                knowledge::receipts(
                    &mut tx,
                    self.scope,
                    self.company(),
                    self.seq + 2,
                    &out.receipts,
                )
                .await
                .map_err(|e| match e {
                    ToolError::Activity(e) => e,
                    other => rejected("ToolFailed", format!("{other:?}")),
                })?;
                let mut msg = json!({"content":message::untrusted(self.name,&out.data)});
                if self.name == "workspace_read"
                    && let Some(r) = message::read(self.args, &out.data)
                {
                    msg["read"] = r
                }
                msg
            }
            Err(ToolError::Activity(e)) => return Err(e),
            Err(ToolError::Invalid(why)) => {
                let error = format!(
                    "the private worker returned an invalid {} result ({why})",
                    self.name
                );
                self.emit(&mut tx, 2, "TOOL_FAILED", json!({"error":error}))
                    .await?;
                tx.commit().await?;
                return Err(rejected("PoolResultInvalid", error));
            }
            Err(ToolError::Outcome(error, mut event)) => {
                event["error"] = error.clone().into();
                self.emit(&mut tx, 2, "TOOL_FAILED", event).await?;
                json!({"content":message::untrusted("tool_error",&json!({"message":error}))})
            }
            Err(ToolError::Input(error)) => {
                let mut event = json!({"error":error});
                let mut msg =
                    json!({"content":message::untrusted("tool_error",&json!({"message":error}))});
                if self.name.starts_with("workspace_") {
                    let state = workspace::committed(&mut tx, self.scope).await?;
                    if let Some((refusal, hash)) =
                        message::refusal(self.name, self.args, &error, state.as_deref())
                    {
                        event["refusal"] = refusal["code"].clone();
                        event["argumentsSha256"] = hash.into();
                        msg["refusal"] = refusal
                    }
                }
                self.emit(&mut tx, 2, "TOOL_FAILED", event).await?;
                msg
            }
        };
        if hosted_call {
            reply["allowed"] = true.into()
        }
        tx.commit().await?;
        Ok(reply)
    }
}
impl RunActivities {
    pub(in crate::hosted) async fn execute_tool(
        &self,
        ctx: &ActivityContext,
        input: Value,
    ) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let seq = workspace::seq(&input)?;
        let raw = s(&input["call"], "name");
        authorize_effect(self, &scope, "tool", seq, raw).await?;
        // Cowork 14e (ADR-0243 addendum): a session decision on this call is consumed through
        // `…/use` immediately before the effect, outside this transaction; only an authorized use
        // lets the call run, and an earlier attempt's use is never repeated.
        let consumed = match input.get("decision").filter(|d| d.is_object()) {
            None => None,
            Some(d) => Some(
                self.consume_allow(s(&input, "token"), &scope, d, &input["call"]["arguments"])
                    .await?,
            ),
        };
        let mut tx = self.transaction(&scope).await?;
        let run = workspace::run(&mut tx, &scope).await?;
        let offered = offers(&mut tx, &scope).await?;
        let original = raw.chars().take(64).collect::<String>();
        let grants = &run["effective_tools"];
        let name = grants
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find(|g| catalog::model_name(g) == original)
            .unwrap_or(&original);
        let entry = catalog::integration(&mut tx, s(&run, "company_id"), name).await?;
        let call = Call {
            scope: &scope,
            run: &run,
            offered: &offered,
            name,
            args: &input["call"]["arguments"],
            seq,
        };
        call.emit(
            &mut tx,
            0,
            "TOOL_REQUESTED",
            json!({"argumentsPreview":message::preview(&call.args.to_string())}),
        )
        .await?;
        let decided = &input["decision"]["requestId"];
        if let Some(Err((why, held))) = &consumed {
            let mut event = json!({"reason":why,"decisionRequestId":decided});
            if *held {
                event["held"] = true.into();
                event["outcome"] = "unknown".into();
            }
            call.emit(&mut tx, 1, "TOOL_REJECTED", event).await?;
            tx.commit().await?;
            return Ok(
                json!({"allowed":false,"content":format!("Refused: {why}. Continue without it.")}),
            );
        }
        let reason = match decision(
            &input["call"],
            name,
            grants,
            entry.as_ref(),
            &offered,
            run["worker_pool_id"].is_string(),
        ) {
            Some(r) => Some(r),
            None => session_mcp(&mut tx, name).await?,
        };
        if let Some(reason) = reason {
            call.emit(&mut tx, 1, "TOOL_REJECTED", json!({"reason":reason}))
                .await?;
            tx.commit().await?;
            return Ok(
                json!({"allowed":false,"content":format!("Refused: {reason}. Continue without it.")}),
            );
        }
        let allowed = match &consumed {
            Some(Ok(id)) => json!({"decisionRequestId":id}),
            _ => json!({}),
        };
        call.emit(&mut tx, 1, "TOOL_ALLOWED", allowed).await?;
        let result = call.execute(self, ctx, &mut tx, entry.as_ref()).await;
        call.finish(tx, result, true).await
    }
    pub(in crate::hosted) async fn record_tool(&self, input: Value) -> Result<Value> {
        let scope = self.envelope(s(&input, "token"))?;
        let mut tx = self.transaction(&scope).await?;
        let run = workspace::run(&mut tx, &scope).await?;
        let offered = offers(&mut tx, &scope).await?;
        let name = s(&input, "name").chars().take(64).collect::<String>();
        let call = Call {
            scope: &scope,
            run: &run,
            offered: &offered,
            name: &name,
            args: &input["arguments"],
            seq: workspace::seq(&input)?,
        };
        if let Err(e) = self.require_pool(&mut tx, &scope).await {
            let error = match &e {
                ActivityError::Application(a) => a.to_string(),
                _ => "the private worker pool is unavailable".into(),
            };
            call.emit(&mut tx, 2, "TOOL_FAILED", json!({"error":error}))
                .await?;
            tx.commit().await?;
            return Err(e);
        }
        let result = call.record(&mut tx, &input["result"]).await;
        call.finish(tx, result, false).await
    }
}
