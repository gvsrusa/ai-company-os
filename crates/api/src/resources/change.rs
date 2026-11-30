use super::Tx;
use crate::http::{Problem, RequestId};
use serde_json::{Value, json};

pub(super) struct Change<'a> {
    pub(super) tenant: &'a str,
    pub(super) user: &'a str,
    pub(super) id: &'a RequestId,
    pub(super) key: &'a str,
    pub(super) kind: &'static str,
    pub(super) version: i32,
}
impl Change<'_> {
    pub(super) async fn record(
        &self,
        tx: &mut Tx,
        verb: &str,
        event: &str,
        metadata: Value,
        mut payload: Value,
    ) -> Result<(), Problem> {
        let Self {
            tenant,
            user,
            id,
            key,
            kind,
            version,
        } = *self;
        sqlx::query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES ($1::text::uuid,'human',$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7::text::jsonb)")
      .bind(tenant).bind(user).bind(format!("{kind}.{verb}")).bind(kind).bind(key).bind(&id.0).bind(metadata.to_string()).execute(&mut **tx).await?;
        payload["actorId"] = json!(user);
        payload["correlationId"] = json!(id.0);
        sqlx::query("INSERT INTO outbox_events (tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES ($1::text::uuid,$2,$3,$4::text::uuid,$5,$6::text::jsonb)")
        .bind(tenant).bind(event).bind(kind).bind(key).bind(version).bind(payload.to_string()).execute(&mut **tx).await?;
        Ok(())
    }
}
