//! Shared user-scoped lock and byte-compatible Node request hashes for transactional creates.
use crate::http::Problem;
use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};

pub struct PostKey<'a> {
    user: String,
    key: Option<std::borrow::Cow<'a, str>>,
    path: &'a str,
    hash: String,
}

impl<'a> PostKey<'a> {
    pub fn new(
        headers: &'a HeaderMap,
        user: &str,
        tenant: Option<&str>,
        path: &'a str,
        body: &Value,
    ) -> Result<Self, Problem> {
        let key = headers
            .get("idempotency-key")
            .map(|v| v.to_str().unwrap_or(""));
        if key.is_some_and(|k| {
            !(8..=128).contains(&k.len())
                || !k
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        }) {
            return Err(Problem::InvalidInput(
                "Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].",
                json!([{"path":"Idempotency-Key","message":"invalid format"}]),
            ));
        }
        let canonical = aicos_js_json::stringify::canonical(body);
        let identity = format!(
            "POST {}:{}\n{canonical}",
            tenant.unwrap_or("-"),
            path.to_ascii_lowercase()
        );
        let hash =
            hex::encode(ring::digest::digest(&ring::digest::SHA256, identity.as_bytes()).as_ref());
        Ok(Self {
            user: user.to_owned(),
            key: key.map(std::borrow::Cow::Borrowed),
            path,
            hash,
        })
    }
    pub fn for_service(mut self, application: &str) -> Self {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        if let Some(raw) = self.key.as_deref() {
            let digest = ring::digest::digest(
                &ring::digest::SHA256,
                format!("application:{application}\n{raw}").as_bytes(),
            );
            self.key = Some(format!("svc.{}", URL_SAFE_NO_PAD.encode(digest.as_ref())).into());
        }
        self
    }
    pub async fn replay(
        &self,
        tx: &mut Transaction<'_, Postgres>,
    ) -> Result<Option<(StatusCode, Value)>, Problem> {
        let Some(key) = self.key.as_deref() else {
            return Ok(None);
        };
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("idem:{}:{key}", self.user))
            .execute(&mut **tx)
            .await?;
        let row=sqlx::query("SELECT request_hash,status_code,response_body::text FROM idempotency_keys WHERE user_id=$1::text::uuid AND key=$2")
            .bind(&self.user).bind(key).fetch_optional(&mut **tx).await?;
        let Some(row) = row else { return Ok(None) };
        if row.try_get::<String, _>("request_hash")? != self.hash {
            return Err(Problem::KeyReuse);
        }
        let status: u16 = row
            .try_get::<i32, _>("status_code")?
            .try_into()
            .map_err(|_| Problem::Internal)?;
        let body = serde_json::from_str(&row.try_get::<String, _>("response_body")?)
            .map_err(|_| Problem::Internal)?;
        Ok(Some((
            StatusCode::from_u16(status).map_err(|_| Problem::Internal)?,
            body,
        )))
    }
    /// For a create whose side effect runs outside its transaction (a provider send between two
    /// commits), `replay`'s transaction lock is released before the result is stored. Holding this
    /// lock on its own connection from before `replay` until after `store` commits makes a second
    /// request with the same key wait and then replay the stored result, so only one side effect
    /// happens per key. A wait longer than `lock_timeout` answers 409 "still in progress" instead.
    /// The lock is released when the returned transaction ends (commit, rollback or drop).
    pub async fn hold(
        &self,
        db: &sqlx::PgPool,
        busy: &'static str,
    ) -> Result<Option<Transaction<'static, Postgres>>, Problem> {
        let Some(key) = self.key.as_deref() else {
            return Ok(None);
        };
        let mut tx = db.begin().await?;
        // Below the pool's 10 s statement_timeout, so a long wait ends as a lock timeout.
        sqlx::query("SET LOCAL lock_timeout='9s'")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("idem-effect:{}:{key}", self.user))
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("55P03") {
                    Problem::ResourceConflict(busy)
                } else {
                    e.into()
                }
            })?;
        Ok(Some(tx))
    }
    pub async fn store(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        result: &Value,
    ) -> Result<(), Problem> {
        self.store_status(tx, StatusCode::CREATED, result).await
    }

    pub async fn store_status(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        status: StatusCode,
        result: &Value,
    ) -> Result<(), Problem> {
        if let Some(key) = self.key.as_deref() {
            sqlx::query("INSERT INTO idempotency_keys (user_id,key,method,path,request_hash,status_code,response_body)
                    VALUES ($1::text::uuid,$2,'POST',$3,$4,$5,$6::text::jsonb)")
                .bind(&self.user).bind(key).bind(self.path).bind(&self.hash).bind(i32::from(status.as_u16())).bind(result.to_string()).execute(&mut **tx).await?;
        }
        Ok(())
    }
}
