use super::*;
use crate::tenants::issue;

const CLOSED: &str = "This request is not waiting on a provider question.";
const NOT_CURRENT: &str = "That is not the request’s open question. Reload to see the current one.";
const DECISIONS: &[&str] = &[
    "triage",
    "accepted",
    "rejected",
    "needs_clarification",
    "alternative_proposed",
    "provider_started",
    "provider_review",
    "provider_rework",
    "published",
    "scheduled",
    "consolidated",
];

struct Member {
    id: String,
    name: String,
    role: String,
    state: String,
    provider: bool,
}

fn stranded(member: Option<&Member>) -> Option<&'static str> {
    let Some(m) = member else {
        return Some("not_a_member");
    };
    match m.state.as_str() {
        "suspended" => Some("suspended"),
        "active" if aicos_authz::can(&m.role, "catalog.write") => None,
        "active" => Some("role_cannot_answer"),
        _ => Some("invited"),
    }
}
struct Question {
    row: PgRow,
    members: Vec<Member>,
}
impl Question {
    async fn load(tx: &mut Tx, key: &str) -> Result<Option<Self>, Problem> {
        let Some(row) = sqlx::query(include_str!("question.sql"))
            .bind(key)
            .fetch_optional(&mut **tx)
            .await?
        else {
            return Ok(None);
        };
        let members=sqlx::query("SELECT m.user_id::text,m.display_name,m.role,m.state,EXISTS(
                SELECT 1 FROM capability_decisions d WHERE d.request_id=$1::text::uuid AND d.actor_id=m.user_id AND d.kind=ANY($2)
            ) AS provider FROM auth.tenant_members() m ORDER BY lower(m.display_name),m.user_id")
            .bind(key).bind(DECISIONS).fetch_all(&mut **tx).await?
            .into_iter().map(|r|Ok::<_,sqlx::Error>(Member{id:r.try_get("user_id")?,name:r.try_get("display_name")?,role:r.try_get("role")?,
                state:r.try_get("state")?,provider:r.try_get("provider")?})).collect::<Result<_,_>>()?;
        Ok(Some(Self { row, members }))
    }
    fn member(&self, id: &str) -> Option<&Member> {
        self.members.iter().find(|m| m.id == id)
    }
    fn person(&self, id: &str) -> Value {
        json!({"userId":id,"displayName":self.member(id).map_or("Former member",|m|&m.name)})
    }
    fn permissions(
        &self,
        ctx: &TenantScope,
    ) -> Result<(bool, bool, Option<&'static str>), Problem> {
        let holder = self.row.try_get::<&str, _>("holder")?;
        let reason = stranded(self.member(holder));
        Ok((
            holder == ctx.user && aicos_authz::can(&ctx.role, "catalog.write"),
            ctx.role == "owner" && reason.is_some() && holder != ctx.user,
            reason,
        ))
    }
    async fn view(&self, ctx: &mut TenantScope) -> Result<Response, Problem> {
        let decision = self.row.try_get::<&str, _>("decision")?;
        let holder = self.row.try_get::<&str, _>("holder")?;
        let version = self.row.try_get::<i32, _>("version")?;
        let (holds, recover, stranded_reason) = self.permissions(ctx)?;
        let mut assignments = vec![];
        for row in sqlx::query("SELECT id::text,kind,assignee_id::text,previous_assignee_id::text,assigned_by::text,reason,request_version,
             to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS assigned_at
             FROM capability_question_assignments WHERE decision_id=$1::text::uuid ORDER BY created_at,id")
             .bind(decision).fetch_all(&mut *ctx.tx).await? {
            assignments.push(json!({"id":row.try_get::<&str,_>("id")?,"kind":row.try_get::<&str,_>("kind")?,
                "assignee":self.person(row.try_get("assignee_id")?),"from":self.person(row.try_get("previous_assignee_id")?),
                "assignedBy":self.person(row.try_get("assigned_by")?),"reason":row.try_get::<&str,_>("reason")?,
                "requestVersion":row.try_get::<i32,_>("request_version")?,"assignedAt":row.try_get::<&str,_>("assigned_at")?}));
        }
        let eligible = self
            .members
            .iter()
            .filter(|m| {
                (holds || recover) && m.id != holder && !m.provider && stranded(Some(m)).is_none()
            })
            .map(|m| json!({"userId":m.id,"displayName":m.name}))
            .collect::<Vec<_>>();
        let dto = json!({"requestId":self.row.try_get::<&str,_>("id")?,"requestVersion":version,"decisionId":decision,
            "text":self.row.try_get::<&str,_>("reason")?,"askedBy":self.person(self.row.try_get("asked_by")?),
            "askedAt":self.row.try_get::<&str,_>("asked_at")?,"requestedBy":self.person(self.row.try_get("requested_by")?),
            "assignee":self.person(holder),"stranded":stranded_reason,"assignments":assignments,
            "you":{"mayAnswer":holds && stranded_reason.is_none(),"mayHandOff":holds,"mayRecover":recover},"eligibleAssignees":eligible});
        Ok(([(header::ETAG, format!("\"{version}\""))], Entity(dto)).into_response())
    }
}
pub(super) async fn get(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    read(&app, &headers, &key)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
async fn read(app: &App, headers: &HeaderMap, key: &str) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "catalog.read").await?;
    let key = uuid_param("requestId", key)?;
    sqlx::query("SELECT 1 FROM capability_requests WHERE id=$1::text::uuid")
        .bind(&key)
        .fetch_optional(&mut *ctx.tx)
        .await?
        .ok_or(Problem::Missing)?;
    let q = Question::load(&mut ctx.tx, &key)
        .await?
        .ok_or(Problem::MissingDetail(CLOSED))?;
    let dto = q.view(&mut ctx).await?;
    ctx.tx.commit().await?;
    Ok(dto)
}
struct Assignment {
    decision: String,
    assignee: String,
    reason: String,
}
fn fields(req: &Request) -> Result<Assignment, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let mut uuid = |name: &str| {
        let s = integration_input::string(name, obj.get(name), &mut errors);
        if s.is_some_and(|s| !valid_dto_uuid(s)) {
            errors.push(issue(name, "Invalid UUID"));
        }
        s.unwrap_or_default().to_ascii_lowercase()
    };
    let decision = uuid("decisionId");
    let assignee = uuid("assigneeId");
    let reason = input::text(obj.get("reason"), "reason", 1, 500, &mut errors);
    input::check_keys(obj, &["decisionId", "assigneeId", "reason"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Assignment {
        decision,
        assignee,
        reason: reason.ok_or(Problem::Internal)?.to_owned(),
    })
}
pub(super) async fn post(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    assign(&app, &id, &key, req)
        .await
        .unwrap_or_else(|p| p.response(&id))
}
fn concurrent() -> Problem {
    Problem::PreconditionFailed("The request changed concurrently. Reload and retry.", None)
}
async fn assign(app: &App, id: &RequestId, key: &str, req: Request) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "catalog.write").await?;
    let key = uuid_param("requestId", key)?;
    let expected = write::expected(req.headers())?;
    let input = fields(&req)?;
    let version: i32 = sqlx::query_scalar(
        "SELECT version FROM capability_requests WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    if i64::from(version) != expected {
        return Err(Problem::PreconditionFailed(
            "The request changed since you loaded it.",
            Some(version),
        ));
    }
    let q = Question::load(&mut ctx.tx, &key)
        .await?
        .ok_or(Problem::ResourceConflict(CLOSED))?;
    if q.row.try_get::<&str, _>("decision")? != input.decision {
        return Err(Problem::ReviewConflict("question_not_current", NOT_CURRENT));
    }
    let (holds, recover, _) = q.permissions(&ctx)?;
    let kind = if holds {
        "handoff"
    } else if recover {
        "recovery"
    } else {
        return Err(Problem::ForbiddenDetail(
            "Only the person who holds the question hands it off; an owner may recover it when they can no longer answer.",
        ));
    };
    let holder = q.row.try_get::<&str, _>("holder")?;
    if input.assignee == holder {
        return Err(Problem::QuestionAssignee(
            "That teammate already holds this question.",
        ));
    }
    let member = q.member(&input.assignee);
    if stranded(member).is_some() {
        return Err(Problem::QuestionAssignee(
            "The question can only be handed to an active member of this organization who may write the catalog.",
        ));
    }
    if member.is_some_and(|m| m.provider) {
        return Err(Problem::QuestionAssignee(
            "That teammate made a provider decision on this request, so they cannot answer for the requesting side (CAP-010).",
        ));
    }
    let assignment:String=sqlx::query_scalar("INSERT INTO capability_question_assignments(tenant_id,company_id,request_id,decision_id,request_version,assignee_id,previous_assignee_id,assigned_by,kind,reason)
        VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5,$6::text::uuid,$7::text::uuid,$8::text::uuid,$9,$10) RETURNING id::text")
        .bind(&ctx.tenant).bind(q.row.try_get::<&str,_>("company_id")?).bind(&key).bind(&input.decision).bind(version).bind(&input.assignee)
        .bind(holder).bind(&ctx.user).bind(kind).bind(&input.reason).fetch_one(&mut *ctx.tx).await.map_err(|e|match e.as_database_error(){
            Some(d) if d.is_unique_violation()=>concurrent(),Some(d) if d.is_check_violation()=>Problem::ReviewConflict("question_not_current",NOT_CURRENT),_=>e.into()
        })?;
    let updated = sqlx::query(
        "UPDATE capability_requests SET state=state WHERE id=$1::text::uuid AND version=$2",
    )
    .bind(&key)
    .bind(version)
    .execute(&mut *ctx.tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(concurrent());
    }
    change::Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"capability_request",version:1}
        .record(&mut ctx.tx,"capability_request.question_assigned","CapabilityQuestionAssigned",
            json!({"decisionId":input.decision,"assignmentId":assignment,"kind":kind,"from":holder,"to":input.assignee,"requestVersion":version,"reason":input.reason}),
            json!({"requestId":key,"decisionId":input.decision,"assignmentId":assignment,"kind":kind})).await?;
    let now = Question::load(&mut ctx.tx, &key)
        .await?
        .ok_or_else(concurrent)?;
    let dto = now.view(&mut ctx).await?;
    ctx.tx.commit().await?;
    Ok(dto)
}
