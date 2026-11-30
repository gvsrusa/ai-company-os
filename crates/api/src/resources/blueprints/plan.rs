use super::*;
use content::{Approval, Execution};

pub(super) struct Item {
    pub(super) kind: &'static str,
    pub(super) key: String,
    pub(super) action: &'static str,
    pub(super) id: Option<String>,
    pub(super) detail: Option<String>,
    pub(super) weakened: Vec<String>,
}

impl Item {
    fn body(&self) -> Value {
        if matches!(self.kind, "execution_policy" | "approval_policy") {
            json!({"kind":self.kind,"key":self.key,"id":self.id,"action":self.action,"detail":self.detail})
        } else {
            json!({"kind":self.kind,"key":self.key,"action":self.action,"id":self.id,"detail":self.detail})
        }
    }

    fn new(
        kind: &'static str,
        key: &str,
        action: &'static str,
        id: Option<String>,
        detail: Option<String>,
    ) -> Self {
        Self {
            kind,
            key: key.into(),
            action,
            id,
            detail,
            weakened: vec![],
        }
    }
    fn policy(
        kind: &'static str,
        key: &str,
        same: Option<bool>,
        weaker: Vec<String>,
        allow: bool,
        kept: &str,
    ) -> Self {
        if let Some(same) = same {
            return if same {
                Self::new(kind, key, "present", None, None)
            } else {
                Self::new(kind, key, "kept", None, Some(kept.into()))
            };
        }
        if weaker.is_empty() {
            return Self::new(kind, key, "create", None, None);
        }
        let detail = format!("weakens default: {}", weaker.join("; "));
        let (action, detail) = if allow {
            (
                "create",
                format!("{detail} (allowed by allowWeakerPolicies)"),
            )
        } else {
            (
                "weakens",
                format!("{detail}. Not applied; set allowWeakerPolicies to apply it."),
            )
        };
        let mut item = Self::new(kind, key, action, None, Some(detail));
        item.weakened = weaker;
        item
    }
}
pub(super) struct Plan {
    pub(super) items: Vec<Item>,
    pub(super) digest: String,
}
impl Plan {
    pub(super) fn count(&self, action: &str) -> i32 {
        self.items.iter().filter(|i| i.action == action).count() as i32
    }
    pub(super) fn body(
        &self,
        company: &str,
        version: &str,
        digest: &str,
        dry: bool,
        allow: bool,
        application: Option<String>,
    ) -> Value {
        json!({"companyId":company,"versionId":version,"digest":digest,"dryRun":dry,"items":self.items.iter().map(Item::body).collect::<Vec<_>>(),
            "created":self.count("create"),"present":self.count("present"),"kept":self.count("kept"),
            "weakens":self.items.iter().filter(|i|!i.weakened.is_empty()).map(|i|&i.key).collect::<std::collections::HashSet<_>>().len(),
            "conflicts":self.count("conflict"),"applicationId":application,"allowWeakerPolicies":allow,"planDigest":self.digest})
    }
}

async fn slugged(
    tx: &mut Tx,
    kind: &'static str,
    company: &str,
    key: &str,
    slug: &str,
) -> Result<Item, Problem> {
    macro_rules! lookup {
        ($table:literal,$status:literal) => {concat!("SELECT id::text,blueprint_key,", $status, " AS status FROM ", $table,
            " WHERE company_id=$1::text::uuid AND (blueprint_key=$2 OR slug=$3) ORDER BY (blueprint_key=$2) DESC NULLS LAST LIMIT 1")};
    }
    let statement = match kind {
        "department" => lookup!("departments", "NULL::text"),
        "agent" => lookup!("agents", "status"),
        "project" => lookup!("projects", "status"),
        _ => return Err(Problem::Internal),
    };
    let row = sqlx::query(statement)
        .bind(company)
        .bind(key)
        .bind(slug)
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else {
        return Ok(Item::new(kind, key, "create", None, None));
    };
    let id = Some(row.try_get("id")?);
    if row.try_get::<Option<&str>, _>("blueprint_key")? != Some(key) {
        return Ok(Item::new(
            kind,
            key,
            "conflict",
            id,
            Some(format!(
                "The slug \"{slug}\" is already used by another {kind} of this company."
            )),
        ));
    }
    if let Some(status @ ("retired" | "archived")) = row.try_get::<Option<&str>, _>("status")? {
        return Ok(Item::new(
            kind,
            key,
            "conflict",
            id,
            Some(format!(
                "The {kind} \"{slug}\" created from this blueprint is {status}; it is not reused."
            )),
        ));
    }
    Ok(Item::new(kind, key, "present", id, None))
}

fn execution_weakenings(p: &Execution) -> Vec<String> {
    let mut result = Vec::new();
    for (field, allowed, want) in [
        (
            "allowedTools",
            &["catalog_search", "task_details"][..],
            &p.allowed_tools,
        ),
        (
            "allowedModelRoutes",
            &["ollama:qwen3:4b"][..],
            &p.allowed_model_routes,
        ),
    ] {
        let added: Vec<_> = want
            .iter()
            .map(String::as_str)
            .filter(|s| !allowed.contains(s))
            .collect();
        if !added.is_empty() {
            result.push(format!("{field} adds {}", added.join(", ")));
        }
    }
    for (field, default, wanted) in [
        ("maxSteps", 8, p.max_steps),
        ("maxToolCalls", 10, p.max_tool_calls),
        ("maxTotalTokens", 60000, p.max_total_tokens),
        ("maxDurationSeconds", 600, p.max_duration_seconds),
        ("maxCostMicros", 1_000_000, p.max_cost_micros),
    ] {
        if wanted > default {
            result.push(format!("{field} {default} → {wanted}"));
        }
    }
    result
}
fn approval_weakenings(p: &Approval) -> Vec<String> {
    let mut result = Vec::new();
    if p.approver_role == "member" {
        result.push("approverRole admin → member".into());
    }
    if p.expires_after_hours > 72 {
        result.push(format!("expiresAfterHours 72 → {}", p.expires_after_hours));
    }
    if p.action == "deployment.promote"
        && p.gated_environments
            .as_ref()
            .is_some_and(|items| !items.iter().any(|s| s == "production"))
    {
        result.push("gatedEnvironments no longer gate production".into());
    }
    result
}

async fn policies(
    tx: &mut Tx,
    company: &str,
    c: &Content,
    allow: bool,
    items: &mut Vec<Item>,
) -> Result<(), Problem> {
    if let Some(p) = &c.execution_policy {
        let row:Option<String>=sqlx::query_scalar("SELECT json_build_array(allowed_tools,allowed_model_routes,max_steps,max_tool_calls,max_total_tokens,max_duration_seconds,max_cost_micros,routing)::text
            FROM execution_policies WHERE company_id=$1::text::uuid FOR UPDATE")
            .bind(company).fetch_optional(&mut **tx).await?;
        let wanted = json!([
            p.allowed_tools,
            p.allowed_model_routes,
            p.max_steps,
            p.max_tool_calls,
            p.max_total_tokens,
            p.max_duration_seconds,
            p.max_cost_micros,
            p.routing
        ]);
        let same = row
            .as_deref()
            .map(parse)
            .transpose()?
            .map(|value| value == wanted);
        items.push(Item::policy(
            "execution_policy",
            "execution_policy",
            same,
            execution_weakenings(p),
            allow,
            "The company has its own execution policy; it is kept.",
        ));
    }
    for p in &c.approval_policies {
        let row:Option<String>=sqlx::query_scalar("SELECT json_build_array(required_approvals,approver_role,expires_after_hours,gated_environments)::text FROM approval_policies
            WHERE company_id=$1::text::uuid AND action=$2 FOR UPDATE").bind(company).bind(&p.action).fetch_optional(&mut **tx).await?;
        let wanted = json!([
            p.required_approvals,
            p.approver_role,
            p.expires_after_hours,
            p.gated_environments
        ]);
        let same = row
            .as_deref()
            .map(parse)
            .transpose()?
            .map(|value| value == wanted);
        items.push(Item::policy(
            "approval_policy",
            &format!("approval_policy:{}", p.action),
            same,
            approval_weakenings(p),
            allow,
            "The company has its own policy for this action; it is kept.",
        ));
    }
    Ok(())
}

pub(super) async fn build(
    tx: &mut Tx,
    company: &str,
    tenant: &str,
    version: &str,
    digest: &str,
    c: &Content,
    allow: bool,
) -> Result<Plan, Problem> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("blueprint-apply:{company}"))
        .execute(&mut **tx)
        .await?;
    let mut items = Vec::new();
    for d in &c.departments {
        items.push(slugged(tx, "department", company, &d.key, &d.slug).await?);
    }
    for a in &c.agents {
        items.push(slugged(tx, "agent", company, &a.key, &a.slug).await?);
    }
    policies(tx, company, c, allow, &mut items).await?;
    for p in &c.projects {
        items.push(slugged(tx, "project", company, &p.key, &p.slug).await?);
        for (kind, key) in p
            .requirements
            .iter()
            .map(|r| ("requirement", &r.key))
            .chain(p.tasks.iter().map(|t| ("task", &t.key)))
        {
            let sql = if kind == "task" {
                "SELECT id::text FROM tasks WHERE company_id=$1::text::uuid AND blueprint_key=$2"
            } else {
                "SELECT id::text FROM requirements WHERE company_id=$1::text::uuid AND blueprint_key=$2"
            };
            let id: Option<String> = sqlx::query_scalar(sql)
                .bind(company)
                .bind(key)
                .fetch_optional(&mut **tx)
                .await?;
            items.push(Item::new(
                kind,
                key,
                if id.is_some() { "present" } else { "create" },
                id,
                None,
            ));
        }
    }
    let binding = json!({"v":1,"tenantId":tenant,"companyId":company,"versionId":version,"versionDigest":digest,"allowWeakerPolicies":allow,
        "items":items.iter().map(|i|json!([i.kind,i.key,i.action,i.id,i.detail])).collect::<Vec<_>>()});
    Ok(Plan {
        items,
        digest: aicos_workspace::revision(aicos_js_json::stringify::canonical(&binding).as_bytes()),
    })
}
