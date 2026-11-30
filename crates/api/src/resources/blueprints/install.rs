use super::*;
use crate::resources::TenantScope;
use plan::Plan;
use std::collections::HashMap;

pub(super) struct Installation<'a> {
    pub(super) ctx: &'a mut TenantScope,
    pub(super) id: &'a RequestId,
    pub(super) company: &'a str,
    pub(super) version: &'a str,
}

fn write_error(error: sqlx::Error) -> Problem {
    if error
        .as_database_error()
        .is_some_and(|e| e.is_unique_violation())
    {
        Problem::BlueprintPlanChanged
    } else {
        error.into()
    }
}

impl Installation<'_> {
    async fn record(
        &mut self,
        kind: &'static str,
        key: &str,
        action: &str,
        event: &str,
        metadata: Value,
    ) -> Result<(), Problem> {
        let mut payload = metadata.clone();
        payload["id"] = json!(key);
        Change {
            tenant: &self.ctx.tenant,
            user: &self.ctx.user,
            id: self.id,
            key,
            kind,
            version: 1,
        }
        .record(&mut self.ctx.tx, action, event, metadata, payload)
        .await
    }

    async fn created(
        &mut self,
        kind: &'static str,
        key: &str,
        action: &str,
        event: &str,
        mut metadata: Value,
    ) -> Result<(), Problem> {
        metadata["blueprintVersionId"] = json!(self.version);
        self.record(kind, key, action, event, metadata).await
    }

    async fn policy_audits(
        &mut self,
        item: &plan::Item,
        action: &str,
        event: &str,
        metadata: Value,
    ) -> Result<(), Problem> {
        self.created("company", self.company, action, event, metadata)
            .await?;
        if !item.weakened.is_empty() {
            self.created(
                "company",
                self.company,
                "blueprint.policy_weakened",
                "BlueprintPolicyWeakened",
                json!({"policy":item.key,"weakens":item.weakened}),
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn write(
        &mut self,
        plan: &mut Plan,
        c: &Content,
        digest: &str,
    ) -> Result<String, Problem> {
        let mut ids: HashMap<String, String> = plan
            .items
            .iter()
            .filter_map(|i| Some((i.key.clone(), i.id.clone()?)))
            .collect();
        let mut positions = HashMap::new();
        for (index, item) in plan.items.iter().enumerate() {
            if item.action == "create" {
                positions.entry(item.key.clone()).or_insert(index);
            }
        }
        for d in &c.departments {
            let Some(&i) = positions.get(&d.key) else {
                continue;
            };
            let key:String=sqlx::query_scalar("INSERT INTO departments (tenant_id,company_id,slug,name,parent_department_id,blueprint_version_id,blueprint_key)
                VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7) RETURNING id::text")
                .bind(&self.ctx.tenant).bind(self.company).bind(&d.slug).bind(&d.name).bind(d.parent_key.as_ref().and_then(|p|ids.get(p)))
                .bind(self.version).bind(&d.key).fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
            ids.insert(d.key.clone(), key.clone());
            plan.items[i].id = Some(key.clone());
            self.created(
                "department",
                &key,
                "department.created",
                "DepartmentCreated",
                json!({"slug":d.slug,"companyId":self.company}),
            )
            .await?;
        }
        for a in &c.agents {
            let Some(&i) = positions.get(&a.key) else {
                continue;
            };
            let key:String=sqlx::query_scalar("INSERT INTO agents
                (tenant_id,company_id,department_id,reports_to_agent_id,slug,name,role_title,instructions,instructions_digest,allowed_tools,model_routes,design_role,created_by,blueprint_version_id,blueprint_key)
                VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13::text::uuid,$14::text::uuid,$15) RETURNING id::text")
                .bind(&self.ctx.tenant).bind(self.company).bind(a.department_key.as_ref().and_then(|p|ids.get(p))).bind(a.reports_to_key.as_ref().and_then(|p|ids.get(p)))
                .bind(&a.slug).bind(&a.name).bind(&a.role_title).bind(&a.instructions).bind(aicos_workspace::revision(a.instructions.as_bytes()))
                .bind(&a.allowed_tools).bind(&a.model_routes).bind(&a.design_role).bind(&self.ctx.user).bind(self.version).bind(&a.key)
                .fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
            ids.insert(a.key.clone(), key.clone());
            plan.items[i].id = Some(key.clone());
            self.created("agent",&key,"agent.created","AgentCreated",json!({"slug":a.slug,"allowedTools":a.allowed_tools,"modelRoutes":a.model_routes,"companyId":self.company})).await?;
        }
        if let (Some(p), Some(&i)) = (&c.execution_policy, positions.get("execution_policy")) {
            sqlx::query("INSERT INTO execution_policies (tenant_id,company_id,allowed_tools,allowed_model_routes,max_steps,max_tool_calls,max_total_tokens,max_duration_seconds,max_cost_micros,routing,updated_by,updated_at)
                VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::text::uuid,clock_timestamp())")
                .bind(&self.ctx.tenant).bind(self.company).bind(&p.allowed_tools).bind(&p.allowed_model_routes).bind(p.max_steps as i32).bind(p.max_tool_calls as i32)
                .bind(p.max_total_tokens as i32).bind(p.max_duration_seconds as i32).bind(p.max_cost_micros as i64).bind(&p.routing).bind(&self.ctx.user)
                .execute(&mut *self.ctx.tx).await.map_err(write_error)?;
            let mut metadata = json!(p);
            metadata["version"] = json!(1);
            self.policy_audits(
                &plan.items[i],
                "execution_policy.updated",
                "ExecutionPolicyUpdated",
                metadata,
            )
            .await?;
        }
        for p in &c.approval_policies {
            let Some(&i) = positions.get(&format!("approval_policy:{}", p.action)) else {
                continue;
            };
            sqlx::query("INSERT INTO approval_policies (tenant_id,company_id,action,required_approvals,approver_role,expires_after_hours,gated_environments,updated_by,updated_at)
                VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7,$8::text::uuid,clock_timestamp())")
                .bind(&self.ctx.tenant).bind(self.company).bind(&p.action).bind(p.required_approvals as i32).bind(&p.approver_role)
                .bind(p.expires_after_hours as i32).bind(&p.gated_environments).bind(&self.ctx.user).execute(&mut *self.ctx.tx).await.map_err(write_error)?;
            let mut metadata = json!(p);
            metadata["from"] = json!(0);
            metadata["to"] = json!(1);
            self.policy_audits(
                &plan.items[i],
                "approval_policy.updated",
                "ApprovalPolicyUpdated",
                metadata,
            )
            .await?;
        }
        for p in &c.projects {
            if let Some(&i) = positions.get(&p.key) {
                let key:String=sqlx::query_scalar("INSERT INTO projects (tenant_id,company_id,slug,name,description,blueprint_version_id,blueprint_key)
                    VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6::text::uuid,$7) RETURNING id::text")
                    .bind(&self.ctx.tenant).bind(self.company).bind(&p.slug).bind(&p.name).bind(&p.description).bind(self.version).bind(&p.key)
                    .fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
                ids.insert(p.key.clone(), key.clone());
                plan.items[i].id = Some(key.clone());
                self.created(
                    "project",
                    &key,
                    "project.created",
                    "ProjectCreated",
                    json!({"slug":p.slug,"companyId":self.company}),
                )
                .await?;
            }
            let project = ids.get(&p.key).ok_or(Problem::Internal)?;
            for r in &p.requirements {
                let Some(&i) = positions.get(&r.key) else {
                    continue;
                };
                let (id,key):(String,String)=sqlx::query_as("INSERT INTO requirements (tenant_id,company_id,project_id,statement,rationale,created_by,blueprint_version_id,blueprint_key)
                    VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::uuid,$7::text::uuid,$8) RETURNING id::text,key")
                    .bind(&self.ctx.tenant).bind(self.company).bind(project).bind(&r.statement).bind(&r.rationale).bind(&self.ctx.user).bind(self.version).bind(&r.key)
                    .fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
                plan.items[i].id = Some(id.clone());
                self.created(
                    "requirement",
                    &id,
                    "requirement.created",
                    "RequirementCreated",
                    json!({"projectId":project,"key":key}),
                )
                .await?;
            }
            for t in &p.tasks {
                let Some(&i) = positions.get(&t.key) else {
                    continue;
                };
                let key:String=sqlx::query_scalar("INSERT INTO tasks (tenant_id,company_id,project_id,title,description,acceptance_criteria,source,source_ref,created_by,blueprint_version_id,blueprint_key)
                    VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6::text::jsonb,'blueprint',$7,$8::text::uuid,$7::text::uuid,$9) RETURNING id::text")
                    .bind(&self.ctx.tenant).bind(self.company).bind(project).bind(&t.title).bind(&t.description).bind(json!(t.acceptance_criteria).to_string())
                    .bind(self.version).bind(&self.ctx.user).bind(&t.key).fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
                plan.items[i].id = Some(key.clone());
                self.created("task",&key,"task.created","TaskCreated",json!({"projectId":project,"title":t.title,"source":"blueprint","sourceRef":self.version})).await?;
            }
        }
        let application:String=sqlx::query_scalar("INSERT INTO blueprint_applications (tenant_id,company_id,blueprint_version_id,created_count,present_count,kept_count,applied_by)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7::text::uuid) RETURNING id::text")
            .bind(&self.ctx.tenant).bind(self.company).bind(self.version).bind(plan.count("create")).bind(plan.count("present")).bind(plan.count("kept"))
            .bind(&self.ctx.user).fetch_one(&mut *self.ctx.tx).await.map_err(write_error)?;
        self.record("company",self.company,"blueprint.applied","BlueprintApplied",json!({"versionId":self.version,"digest":digest,"applicationId":application,
            "created":plan.count("create"),"present":plan.count("present"),"kept":plan.count("kept")})).await?;
        Ok(application)
    }
}
