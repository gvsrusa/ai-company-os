//! Shared user-scoped lock and byte-compatible Node request hashes for transactional creates.
use crate::http::Problem;
use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};

pub struct PostKey<'a> {
    user: String,
    key: Option<&'a str>,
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
        let mut canonical = body.clone();
        canonical.sort_all_objects();
        let identity = format!(
            "POST {}:{}\n{canonical}",
            tenant.unwrap_or("-"),
            path.to_ascii_lowercase()
        );
        let hash =
            hex::encode(ring::digest::digest(&ring::digest::SHA256, identity.as_bytes()).as_ref());
        Ok(Self {
            user: user.to_owned(),
            key,
            path,
            hash,
        })
    }
    pub async fn replay(
        &self,
        tx: &mut Transaction<'_, Postgres>,
    ) -> Result<Option<(StatusCode, Value)>, Problem> {
        let Some(key) = self.key else { return Ok(None) };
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
        if let Some(key) = self.key {
            sqlx::query("INSERT INTO idempotency_keys (user_id,key,method,path,request_hash,status_code,response_body)
                    VALUES ($1::text::uuid,$2,'POST',$3,$4,$5,$6::text::jsonb)")
                .bind(&self.user).bind(key).bind(self.path).bind(&self.hash).bind(i32::from(status.as_u16())).bind(result.to_string()).execute(&mut **tx).await?;
        }
        Ok(())
    }
}
