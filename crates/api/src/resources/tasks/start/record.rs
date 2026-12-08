use super::*;

pub(super) struct Run<'a> {
    pub authorization: Option<&'a authorized::Authorization<'a>>,
    pub task: &'a str,
    pub agent: &'a str,
    pub name: &'a str,
    pub company: &'a str,
    pub project: &'a str,
    pub repo: Option<&'a str>,
    pub pool: Option<&'a str>,
    pub preview: &'a Value,
    pub tools: &'a [String],
    pub routes: &'a [String],
    pub data: &'a Value,
    pub feedback: Option<&'a str>,
    pub baseline: Option<&'a str>,
    pub files: Option<&'a (&'a str, file_starts::PinnedSource)>,
    /// ADR-0207: the accountable owner of a service-owned employee, recorded as the initiator.
    pub service_owner: Option<&'a str>,
}

impl Run<'_> {
    async fn authz(&self, tx: &mut Tx) -> Result<Value, Problem> {
        let connections:Vec<String>=sqlx::query_scalar("SELECT c.id::text FROM connections c JOIN repositories r ON r.connection_id=c.id WHERE c.status='active' AND r.id=$1::text::uuid")
            .bind(self.repo).fetch_all(&mut **tx).await?;
        let grants:Vec<String>=sqlx::query_scalar("SELECT g.id::text FROM access_grants g JOIN applications a ON a.id=g.consumer_application_id
            WHERE a.owning_project_id=$1::text::uuid AND g.status='approved' AND (g.expires_at IS NULL OR g.expires_at>now()) ORDER BY g.id")
            .bind(self.project).fetch_all(&mut **tx).await?;
        Ok(
            json!({"policyVersion":self.preview["policyVersion"],"tools":self.tools,"connectionIds":connections,"grantIds":grants}),
        )
    }

    pub(super) async fn save(&self, tx: &mut Tx, c: &Change<'_>) -> Result<(), Problem> {
        let authz = self.authz(tx).await?;
        let author = self
            .service_owner
            .unwrap_or_else(|| self.authorization.map_or(c.user, |a| a.author));
        let intent = self.authorization.map(|a| a.id);
        let reason = if intent.is_some() {
            format!("started run with {}, authorized in advance", self.name)
        } else {
            format!("started run with {}", self.name)
        };
        let route = self.routes.first().ok_or(Problem::Internal)?;
        let (provider, model) = route.split_once(':').unwrap_or((route, ""));
        let repair = self.data["testRepair"] == true;
        let green = self.data["publishOnlyIfGreen"] == true;
        let change = self.data["repositoryChangeRequired"] == true;
        let routing = self.preview["routing"].as_str().ok_or(Problem::Internal)?;
        let inserted = sqlx::query(include_str!("insert.sql"))
            .bind(c.key)
            .bind(self.task)
            .bind(self.agent)
            .bind(provider)
            .bind(model)
            .bind(self.preview["limits"].to_string())
            .bind(self.tools)
            .bind(self.routes)
            .bind(routing)
            .bind(authz.to_string())
            .bind(author)
            .bind(&c.id.0)
            .bind(self.feedback)
            .bind(repair)
            .bind(green)
            .bind(change)
            .bind(self.data["baselineCheckId"].as_str())
            .bind(self.data["mandateId"].as_str())
            .execute(&mut **tx)
            .await
            .map_err(|e| {
                if let Some(reason) = e.as_database_error() {
                    if reason.is_unique_violation() {
                        return Problem::ResourceConflict(
                            "This task already has a run in progress.",
                        );
                    }
                    if reason.is_foreign_key_violation() {
                        return Problem::Missing;
                    }
                }
                e.into()
            })?;
        if inserted.rows_affected() != 1 {
            return Err(Problem::Missing);
        }
        // ADR-0223: the skills this run is given (or not, and why), pinned by version and digest.
        crate::resources::skills::versions::record_run(
            tx,
            c.tenant,
            self.company,
            self.task,
            self.agent,
            c.key,
            self.tools,
        )
        .await?;
        let mut common = json!({"tools":self.tools,"modelRoutes":self.routes,"routing":routing,"authz":authz,"workerPoolId":self.pool,"initiatedBy":author});
        if let Some(intent) = intent {
            common["runIntentId"] = json!(intent);
        }
        if let Some((run, files)) = self.files {
            files
                .copy_to_run(tx, c, self.company, self.task, run)
                .await?;
            common["startsFrom"] = json!({"runId":run,"terminalSeq":files.terminal_seq,"baseSha":files.base_sha,"manifestDigest":files.digest,"files":files.files});
        }
        if let Some(sha) = self.baseline {
            common["baselineCheckId"] = self.data["baselineCheckId"].clone();
            common["baselineSha"] = json!(sha);
        }
        if green {
            common["publishOnlyIfGreen"] = json!(true);
        }
        if let Some(m) = self.data["mandateId"].as_str() {
            common["mandateId"] = json!(m);
        }
        if let Some(owner) = self.service_owner {
            common["serviceOwnerId"] = json!(owner);
            common["startedBy"] = json!(c.user);
        }
        if change {
            common["repositoryChangeRequired"] = json!(true);
        }
        let mut event = common.clone();
        if repair {
            event["testRepair"] = json!(true);
        }
        if let Some(feedback) = self.feedback {
            event["feedbackTransitionId"] = json!(feedback);
        }
        event["correlationId"] = json!(c.id.0);
        event["limits"] = self.preview["limits"].clone();
        sqlx::query("INSERT INTO run_events(tenant_id,company_id,run_id,seq,type,payload) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,0,'RUN_QUEUED',$4::text::jsonb)")
            .bind(c.tenant).bind(self.company).bind(c.key).bind(event.to_string()).execute(&mut **tx).await?;
        sqlx::query("INSERT INTO run_dispatches(tenant_id,company_id,task_id,run_id,workflow_id,intent_id,cause,execution_route,created_by)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,'agent-run-'||$4,$6::text::uuid,$7::text::jsonb,'ledger',$5::text::uuid)")
            .bind(c.tenant).bind(self.company).bind(self.task).bind(c.key).bind(c.user).bind(intent).bind(self.authorization.map_or_else(||"{}".into(),|a|a.cause.to_string())).execute(&mut **tx).await?;
        sqlx::query("UPDATE tasks SET state='running', assignee_agent_id=$2::text::uuid WHERE id=$1::text::uuid")
            .bind(self.task).bind(self.agent).execute(&mut **tx).await?;
        sqlx::query("INSERT INTO task_transitions(tenant_id,company_id,task_id,from_state,to_state,actor_type,actor_id,reason,run_id,correlation_id)
            VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,'ready','running','human',$4::text::uuid,$5,$6::text::uuid,$7::text::uuid)")
            .bind(c.tenant).bind(self.company).bind(self.task).bind(author).bind(reason).bind(c.key).bind(&c.id.0).execute(&mut **tx).await?;
        common["taskId"] = json!(self.task);
        common["agentId"] = json!(self.agent);
        common["feedbackTransitionId"] = json!(self.feedback);
        common["testRepair"] = json!(repair);
        // A mandate's follow-up is started by the tenant's service principal (ADR-0208).
        let kind: String = sqlx::query_scalar("SELECT auth.current_user_kind()")
            .fetch_one(&mut **tx)
            .await?;
        c.record_as(
            tx,
            &kind,
            "agent_run.queued",
            "AgentRunQueued",
            common,
            json!({"runId":c.key,"taskId":self.task,"agentId":self.agent}),
        )
        .await
    }
}
