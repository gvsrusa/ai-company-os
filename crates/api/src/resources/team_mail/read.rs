//! Reading team mail. `GET /v1/objectives/{objective_id}/team-mail` lists the plan's assignments
//! with whether the caller acts for each (and, for those, how many delivered messages await
//! acknowledgement), and with `assignment=<key>` one page of that assignment's mailbox; only a
//! steward of the assignment reads it (403 otherwise). `GET /v1/team-mail/{message_id}` is one
//! message to its sender or recipient (404 to anyone else). An attachment's bytes are read
//! through a fresh authorization: a current recipient steward, a delivered message, a current
//! sender authority, no revocation and bytes that still match the recorded digest.
use super::{
    PAGE, Select, applied_plan, assignments, coded, message, messages, position_param,
    recipient_required, scope, uuid_param,
};
use crate::{
    App,
    http::{Entity, Problem, RequestId},
    resources::{artifacts::RawArtifact, input, query},
};
use axum::{
    extract::{Extension, Path, RawQuery, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::Row;

struct MailboxQuery {
    draft: Option<String>,
    assignment: Option<String>,
    before: Option<i64>,
}

fn mailbox_query(raw: &str) -> Result<MailboxQuery, Problem> {
    let fields = query::fields(raw);
    let mut errors = vec![];
    let draft = fields
        .contains_key("draftId")
        .then(|| query::uuid(&fields, "draftId", &mut errors).map(str::to_ascii_lowercase))
        .flatten();
    let assignment = match fields.get("assignment") {
        None => None,
        Some(Value::String(s))
            if (1..=40).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') =>
        {
            Some(s.clone())
        }
        Some(_) => {
            errors.push(crate::tenants::issue(
                "assignment",
                "Expected an assignment key of the plan",
            ));
            None
        }
    };
    let before = fields.contains_key("before").then(|| {
        query::integer(
            &fields,
            "before",
            0,
            1,
            Some(i64::from(i32::MAX)),
            &mut errors,
        )
    });
    if before.is_some() && assignment.is_none() {
        errors.push(crate::tenants::issue(
            "before",
            "A mailbox page needs its assignment",
        ));
    }
    input::check_keys(&fields, &["draftId", "assignment", "before"], &mut errors);
    if errors.is_empty() {
        Ok(MailboxQuery {
            draft,
            assignment,
            before,
        })
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn mailbox(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(objective): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    mailbox_inner(
        &app,
        &headers,
        &objective,
        raw.as_deref().unwrap_or_default(),
    )
    .await
    .map(|v| Entity(v).into_response())
    .unwrap_or_else(|e| e.response(&id))
}

async fn mailbox_inner(
    app: &App,
    headers: &HeaderMap,
    objective: &str,
    raw: &str,
) -> Result<Value, Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    let objective = uuid_param("objectiveId", objective)?;
    let q = mailbox_query(raw)?;
    let Some((draft, _, _)) = applied_plan(&mut ctx.tx, &objective, q.draft.as_deref()).await?
    else {
        if q.draft.is_some() {
            return Err(Problem::Missing);
        }
        ctx.tx.commit().await?;
        return Ok(
            json!({"objectiveId":objective,"draftId":null,"assignments":[],"mailbox":null,
            "viewer":{"canSend":false}}),
        );
    };
    let all = assignments(&mut ctx.tx, &draft, None).await?;
    let mut mailbox = Value::Null;
    if let Some(key) = &q.assignment {
        let a = all
            .iter()
            .find(|a| &a.key == key)
            .ok_or(Problem::MissingDetail(
                "That assignment is not part of this plan.",
            ))?;
        if !a.steward {
            return Err(recipient_required());
        }
        let mut page = messages(
            &mut ctx.tx,
            &ctx.role,
            Select {
                id: None,
                mailbox: Some((&draft, key, q.before.unwrap_or(i64::from(i32::MAX)))),
            },
            PAGE + 1,
        )
        .await?;
        let more = page.len() as i64 > PAGE;
        page.truncate(PAGE as usize);
        let next = if more {
            page.last().map(|m| m["sequence"].clone())
        } else {
            None
        };
        mailbox = json!({"assignment":key,"messages":page,"nextBefore":next});
    }
    let writer = aicos_authz::can(&ctx.role, "task.write");
    let list: Vec<Value> = all
        .iter()
        .map(|a| {
            json!({"key":a.key,"taskId":a.task,"title":a.title,"state":a.state,"employee":a.employee(),
                "actsFor":a.steward,"unacknowledged":a.unacknowledged})
        })
        .collect();
    let can_send = writer && all.iter().any(|a| a.steward);
    ctx.tx.commit().await?;
    Ok(
        json!({"objectiveId":objective,"draftId":draft,"assignments":list,"mailbox":mailbox,
        "viewer":{"canSend":can_send}}),
    )
}

pub(super) async fn detail(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let key = uuid_param("messageId", &key)?;
        let dto = message(&mut ctx.tx, &ctx.role, &key).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(Entity(dto).into_response())
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn attachment(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, position)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    attachment_inner(&app, &headers, &key, &position)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn attachment_inner(
    app: &App,
    headers: &HeaderMap,
    key: &str,
    position: &str,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "company.read").await?;
    let key = uuid_param("messageId", key)?;
    let position = position_param(position)?;
    let m = message(&mut ctx.tx, &ctx.role, &key).await?;
    if m["viewer"]["isRecipient"] != true {
        return Err(recipient_required());
    }
    if m["delivery"]["state"] != "delivered" {
        return Err(coded(
            "team_mail_undelivered",
            "This message was not delivered, so its attachments cannot be read.",
        ));
    }
    let a = m["attachments"]
        .as_array()
        .and_then(|list| list.iter().find(|a| a["position"] == position))
        .ok_or(Problem::Missing)?;
    if a["access"] == "revoked" {
        return Err(coded(
            "team_mail_attachment_revoked",
            "The sender revoked this attachment; the message and its delivery are unchanged.",
        ));
    }
    if m["sender"]["authority"]["status"] != "current" {
        return Err(coded(
            "team_mail_authority_expired",
            "The authority this message was sent under has ended, so its attachments can no longer be read.",
        ));
    }
    let row = sqlx::query(
        "SELECT x.bytes, x.content_type, 'sha256:'||encode(sha256(x.bytes),'hex') AS computed
           FROM artifacts x
           JOIN agent_runs r ON r.tenant_id=x.tenant_id AND r.id=x.run_id
          WHERE x.id=$1::text::uuid AND x.run_id=$2::text::uuid AND x.sha256=$3
            AND r.task_id=$4::text::uuid",
    )
    .bind(a["artifactId"].as_str())
    .bind(a["runId"].as_str())
    .bind(a["digest"].as_str())
    .bind(m["sender"]["assignment"]["taskId"].as_str())
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some(row) = row.filter(|r| r.try_get::<&str, _>("computed").ok() == a["digest"].as_str())
    else {
        return Err(coded(
            "team_mail_attachment_inaccessible",
            "This attachment's bytes are no longer available as they were sent.",
        ));
    };
    let bytes: Vec<u8> = row.try_get("bytes")?;
    let mime = if row.try_get::<&str, _>("content_type")? == "image/png" {
        "image/png"
    } else {
        "text/plain; charset=utf-8"
    };
    ctx.tx.commit().await?;
    let digest = a["digest"].as_str().unwrap_or_default().to_owned();
    let mut response = (
        [
            (header::CONTENT_TYPE, mime.to_owned()),
            (header::CONTENT_DISPOSITION, "inline".to_owned()),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox".to_owned(),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
            // Access can end at any time; nothing may serve these bytes from a cache.
            (header::CACHE_CONTROL, "private, no-store".to_owned()),
            (header::ETAG, format!("\"{digest}\"")),
        ],
        bytes,
    )
        .into_response();
    response.extensions_mut().insert(RawArtifact);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mailbox_query_is_strict() {
        let Ok(q) = mailbox_query("") else { panic!() };
        assert!(q.draft.is_none() && q.assignment.is_none() && q.before.is_none());
        let Ok(q) =
            mailbox_query("draftId=0B9E6A3C-1D2E-4F50-8A6B-7C8D9E0F1A2B&assignment=api&before=7")
        else {
            panic!()
        };
        assert_eq!(
            q.draft.as_deref(),
            Some("0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b")
        );
        assert_eq!(q.assignment.as_deref(), Some("api"));
        assert_eq!(q.before, Some(7));
        assert!(mailbox_query("before=7").is_err());
        assert!(mailbox_query("assignment=Api").is_err());
        assert!(mailbox_query("assignment=api&before=0").is_err());
        assert!(mailbox_query("draftId=nope").is_err());
        assert!(mailbox_query("box=sent").is_err());
    }
}
