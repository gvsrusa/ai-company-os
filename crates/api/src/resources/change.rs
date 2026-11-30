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
    pub(super) async fn transaction(&self, db: &sqlx::PgPool) -> Result<Tx, Problem> {
        let mut tx = db.begin().await?;
        sqlx::query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)")
            .bind(self.user)
            .bind(self.tenant)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    pub(super) async fn record(
        &self,
        tx: &mut Tx,
        action: &str,
        event: &str,
        metadata: Value,
        payload: Value,
    ) -> Result<(), Problem> {
        self.record_as(tx, "human", action, event, metadata, payload)
            .await
    }
    pub(super) async fn record_as(
        &self,
        tx: &mut Tx,
        actor_type: &str,
        action: &str,
        event: &str,
        metadata: Value,
        payload: Value,
    ) -> Result<(), Problem> {
        self.write(tx, actor_type, action, event, metadata, payload)
            .await?;
        Ok(())
    }
    pub(super) async fn write(
        &self,
        tx: &mut Tx,
        actor_type: &str,
        action: &str,
        event: &str,
        metadata: Value,
        mut payload: Value,
    ) -> Result<(), sqlx::Error> {
        let Self {
            tenant,
            user,
            id,
            key,
            kind,
            version,
        } = *self;
        sqlx::query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,resource_type,resource_id,correlation_id,event_metadata) VALUES ($1::text::uuid,$8,$2::text::uuid,$3,$4,$5::text::uuid,$6::text::uuid,$7::text::jsonb)")
      .bind(tenant).bind(user).bind(action).bind(kind).bind(key).bind(&id.0).bind(metadata.to_string()).bind(actor_type).execute(&mut **tx).await?;
        payload["actorId"] = json!(user);
        payload["correlationId"] = json!(id.0);
        sqlx::query("INSERT INTO outbox_events (tenant_id,event_type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES ($1::text::uuid,$2,$3,$4::text::uuid,$5,$6::text::jsonb)")
        .bind(tenant).bind(event).bind(kind).bind(key).bind(version).bind(payload.to_string()).execute(&mut **tx).await?;
        Ok(())
    }
}
