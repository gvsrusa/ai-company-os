//! Provider-aware pairing review (slice 21 follow-up, ADR-0241 amendment; ADR-0232 authority).
//!
//! One non-Telegram pairing request as its person (or an owner/admin) may see it: the provider
//! account and its current version, the requester, project, commands and expiry, the actor and
//! conversation the authenticated callback claimed it with (opaque references plus the provider's
//! own IDs for review), the binding it became, and every immutable decision receipt. For the
//! initiating person, while the claim is open on a verified account, `approval` is exactly the
//! body that approves it; any change to that tuple makes the API refuse.
use super::super::bindings::manager;
use crate::{http::Problem, resources::Tx};
use serde_json::{Value, json};
use sqlx::Row;

macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

const PAIRINGS: &str = concat!(
    r#"SELECT c.id::text AS id, c.provider, c.user_id::text AS user_id,
       (SELECT d.display_name FROM auth.tenant_members() d WHERE d.user_id=c.user_id) AS person_name,
       c.user_id = auth.current_user_id() AS mine, c.project_id::text AS project_id,
       p.name AS project_name, c.commands, c.state, c.expires_at <= now() AS expired, "#,
    iso!("c.expires_at"),
    " AS expires_at, ",
    iso!("c.created_at"),
    " AS created_at, ",
    iso!("c.claimed_at"),
    r#" AS claimed_at, c.external_display,
       c.claimed_actor_ref_id::text AS actor_ref, c.claimed_conversation_ref_id::text AS conversation_ref,
       xa.external_id AS actor_external, xc.external_id AS conversation_external,
       a.id::text AS account_id, a.version AS account_version, a.status AS account_status,
       a.external_account_id, a.display_name AS account_display,
       b.id::text AS binding_id, b.status AS binding_status, b.revision AS binding_revision,
       coalesce((SELECT json_agg(json_build_object(
                   'id', d.id, 'decision', d.decision, 'provider', d.provider,
                   'accountId', d.account_id, 'actorRef', d.actor_ref_id,
                   'conversationRef', d.conversation_ref_id, 'bindingId', d.binding_id,
                   'bindingRevision', d.binding_revision,
                   'decidedBy', json_build_object('id', d.decided_by, 'displayName',
                      (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id=d.decided_by)),
                   'decidedAt', "#,
    iso!("d.decided_at"),
    r#") ORDER BY d.decided_at, d.id)
                   FROM channel_pairing_decisions d
                  WHERE d.tenant_id=c.tenant_id AND d.challenge_id=c.id), '[]'::json)::text AS receipts
  FROM channel_binding_challenges c
  JOIN channel_accounts a ON a.tenant_id=c.tenant_id AND a.id=c.account_id
  LEFT JOIN projects p ON p.tenant_id=c.tenant_id AND p.id=c.project_id
  LEFT JOIN channel_external_ids xa ON xa.tenant_id=c.tenant_id AND xa.id=c.claimed_actor_ref_id
  LEFT JOIN channel_external_ids xc ON xc.tenant_id=c.tenant_id AND xc.id=c.claimed_conversation_ref_id
  LEFT JOIN channel_bindings b ON b.tenant_id=c.tenant_id AND b.challenge_id=c.id
 WHERE c.company_id=$1::text::uuid AND c.provider <> 'telegram'
   AND ($2::text IS NULL OR c.account_id=$2::text::uuid)
   AND ($3::text IS NULL OR c.id=$3::text::uuid)
   AND ($3::text IS NOT NULL OR (c.state <> 'superseded' AND c.created_at > now() - interval '30 days'))
 ORDER BY (c.state IN ('pending','claimed') AND c.expires_at > now()) DESC, c.created_at DESC, c.id
 LIMIT 50"#
);

/// Non-Telegram pairing requests the caller may see (RLS: their own; owners and admins: the
/// company's), optionally of one account or one challenge.
pub(in crate::resources::channels) async fn pairings(
    tx: &mut Tx,
    role: &str,
    company: &str,
    account: Option<&str>,
    id: Option<&str>,
) -> Result<Vec<Value>, Problem> {
    let rows = sqlx::query(PAIRINGS)
        .bind(company)
        .bind(account)
        .bind(id)
        .fetch_all(&mut **tx)
        .await?;
    let writes = aicos_authz::can(role, "task.write");
    rows.iter()
        .map(|r| {
            let state: &str = r.try_get("state")?;
            let expired: bool = r.try_get("expired")?;
            let mine: bool = r.try_get("mine")?;
            let open = matches!(state, "pending" | "claimed") && !expired;
            let verified = r.try_get::<&str, _>("account_status")? == "verified";
            let shown = if matches!(state, "pending" | "claimed") && expired {
                "expired"
            } else {
                state
            };
            let provider: &str = r.try_get("provider")?;
            let commands: Vec<String> = r.try_get("commands")?;
            let expires: &str = r.try_get("expires_at")?;
            let claimed = match (
                r.try_get::<Option<&str>, _>("actor_ref")?,
                r.try_get::<Option<&str>, _>("conversation_ref")?,
                r.try_get::<Option<&str>, _>("claimed_at")?,
            ) {
                (Some(actor), Some(conversation), Some(at)) => Some((actor, conversation, at)),
                _ => None,
            };
            let approvable = writes && mine && open && state == "claimed" && verified;
            let approval = match claimed {
                Some((actor, conversation, _)) if approvable => json!({
                    "provider": provider,
                    "accountId": r.try_get::<&str,_>("account_id")?,
                    "accountVersion": r.try_get::<i32,_>("account_version")?,
                    "actorRef": actor,
                    "conversationRef": conversation,
                    "projectId": r.try_get::<&str,_>("project_id")?,
                    "commands": commands,
                    "expiresAt": expires,
                }),
                _ => Value::Null,
            };
            let binding = match r.try_get::<Option<&str>, _>("binding_id")? {
                Some(id) => json!({
                    "id": id,
                    "status": r.try_get::<Option<&str>,_>("binding_status")?,
                    "revision": r.try_get::<Option<i32>,_>("binding_revision")?,
                }),
                None => Value::Null,
            };
            let receipts: Value = serde_json::from_str(r.try_get::<&str, _>("receipts")?)
                .map_err(|_| Problem::Internal)?;
            Ok(json!({
                "id": r.try_get::<&str,_>("id")?,
                "provider": provider,
                "state": shown,
                "account": {
                    "id": r.try_get::<&str,_>("account_id")?,
                    "version": r.try_get::<i32,_>("account_version")?,
                    "status": r.try_get::<&str,_>("account_status")?,
                    "externalAccountId": r.try_get::<Option<&str>,_>("external_account_id")?,
                    "displayName": r.try_get::<Option<&str>,_>("account_display")?,
                },
                "requester": {"id": r.try_get::<&str,_>("user_id")?,
                              "displayName": r.try_get::<Option<&str>,_>("person_name")?,
                              "isYou": mine},
                "projectId": r.try_get::<&str,_>("project_id")?,
                "projectName": r.try_get::<Option<&str>,_>("project_name")?,
                "commands": commands,
                "createdAt": r.try_get::<&str,_>("created_at")?,
                "expiresAt": expires,
                "claimed": match claimed {
                    Some((actor, conversation, at)) => json!({
                        "actorRef": actor,
                        "conversationRef": conversation,
                        "actorId": r.try_get::<Option<&str>,_>("actor_external")?,
                        "conversationId": r.try_get::<Option<&str>,_>("conversation_external")?,
                        "display": r.try_get::<Option<&str>,_>("external_display")?,
                        "claimedAt": at,
                    }),
                    None => Value::Null,
                },
                "binding": binding,
                "approval": approval,
                "receipts": receipts,
                "viewer": {
                    "canApprove": approvable && claimed.is_some(),
                    "canReject": writes && open && (mine || manager(role)),
                },
            }))
        })
        .collect()
}
