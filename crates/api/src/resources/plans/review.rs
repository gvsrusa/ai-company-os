mod dismiss;
pub(super) use dismiss::dismiss;
mod write;
use super::*;
pub(super) use write::{answer, handoff};

struct Route {
    row: PgRow,
    recipient: Option<String>,
    routing: &'static str,
    fallback: Option<&'static str>,
    revision: i32,
}

impl Route {
    async fn load(tx: &mut Tx, key: &str) -> Result<Self, Problem> {
        let row = sqlx::query(include_str!("review/route.sql"))
            .bind(key)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(Problem::Missing)?;
        let assignee: Option<String> = row.try_get("assignee_id")?;
        let eligible: bool = row.try_get("eligible")?;
        let (recipient, routing, fallback) = match (eligible, assignee) {
            (true, Some(a)) => (Some(a), "assignee", None),
            (true, None) => (Some(row.try_get("created_by")?), "creator", None),
            (false, Some(_)) => (None, "fallback", Some("assignee_ineligible")),
            (false, None) => (None, "fallback", Some("creator_ineligible")),
        };
        let revision = row.try_get::<Option<i32>, _>("revision")?.unwrap_or(0);
        Ok(Self {
            row,
            recipient,
            routing,
            fallback,
            revision,
        })
    }
    fn back(&self, me: &str) -> Result<Option<&str>, Problem> {
        Ok(self
            .row
            .try_get::<Option<&str>, _>("previous_assignee_id")?
            .or(self.row.try_get("assigned_by")?)
            .filter(|who| *who != me))
    }
}

async fn view(ctx: &mut TenantScope, key: &str) -> Result<Value, Problem> {
    let r = Route::load(&mut ctx.tx, key).await?;
    let members:Vec<(String,String,bool)>=sqlx::query_as("SELECT user_id::text,display_name,state='active' AND role IN ('owner','admin','member') FROM auth.tenant_members() ORDER BY display_name,user_id")
        .fetch_all(&mut *ctx.tx).await?;
    let person = |who: &str| json!({"userId":who,"displayName":members.iter().find(|(id,..)|id==who).map_or("A former member",|m|m.1.as_str())});
    let ready = r.row.try_get::<&str, _>("status")? == "ready";
    let mut exchanges = Vec::new();
    let mut answered = false;
    for q in sqlx::query(include_str!("review/questions.sql"))
        .bind(key)
        .fetch_all(&mut *ctx.tx)
        .await?
    {
        let revision: i32 = q.try_get("revision")?;
        let answer = if let (Some(text), Some(who), Some(to)) = (
            q.try_get::<Option<&str>, _>("answer")?,
            q.try_get::<Option<&str>, _>("answered_by")?,
            q.try_get::<Option<&str>, _>("returned_to")?,
        ) {
            answered |= revision == r.revision;
            json!({"text":text,"answeredBy":person(who),"answeredAt":q.try_get::<&str,_>("answered_at")?,
                "reviewedVersion":q.try_get::<i32,_>("reviewed_version")?,"returnedTo":person(to)})
        } else {
            Value::Null
        };
        exchanges.push(json!({"assignmentId":q.try_get::<&str,_>("id")?,"revision":revision,"question":q.try_get::<&str,_>("note")?,
            "askedBy":person(q.try_get("assigned_by")?),"askedOf":person(q.try_get("assignee_id")?),"askedAt":q.try_get::<&str,_>("asked_at")?,
            "askedAtVersion":q.try_get::<i32,_>("draft_version")?,"answer":answer}));
    }
    let note = r.row.try_get::<Option<&str>, _>("note")?;
    let assignment = if let Some(a) = r.row.try_get::<Option<&str>, _>("assignment_id")? {
        json!({"id":a,"revision":r.revision,"draftVersion":r.row.try_get::<i32,_>("draft_version")?,
            "assignee":person(r.row.try_get("assignee_id")?),"previous":r.row.try_get::<Option<&str>,_>("previous_assignee_id")?.map(person),
            "assignedBy":person(r.row.try_get("assigned_by")?),"createdAt":r.row.try_get::<&str,_>("created_at")?,"note":note})
    } else {
        Value::Null
    };
    let mine = r.recipient.as_deref() == Some(&ctx.user);
    let may_write = aicos_authz::can(&ctx.role, "task.write");
    let answer_return = if ready
        && may_write
        && mine
        && r.routing == "assignee"
        && note.is_some()
        && !answered
    {
        let back = r.back(&ctx.user)?;
        json!({"returnTo":back.map(person),"returnToEligible":back.is_some_and(|b|members.iter().any(|(id,_,eligible)|id==b && *eligible))})
    } else {
        Value::Null
    };
    let candidates: Vec<_> = members
        .iter()
        .filter(|(id, _, eligible)| ready && *eligible && Some(id) != r.recipient.as_ref())
        .map(|(id, name, _)| json!({"userId":id,"displayName":name}))
        .collect();
    Ok(
        json!({"draftId":key,"draftVersion":r.row.try_get::<i32,_>("version")?,"status":r.row.try_get::<&str,_>("status")?,
        "revision":r.revision,"recipient":r.recipient.as_deref().map(person),"routing":r.routing,"fallback":r.fallback,"assignment":assignment,
        "mayHandOff":ready && may_write && (mine || matches!(ctx.role.as_str(),"owner"|"admin")),
        "candidates":candidates,"answerReturn":answer_return,"exchanges":exchanges}),
    )
}
pub(super) async fn get_review(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("draftId", &key)?;
        let dto = view(&mut ctx, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}
