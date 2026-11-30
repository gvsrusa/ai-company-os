use super::*;

pub(super) async fn requirements(
    ctx: &mut TenantScope,
    p: &str,
    f: &Filters,
    token: Option<&Value>,
) -> Result<Vec<PgRow>, Problem> {
    let after = token
        .map(|v| {
            let tier = v["tier"]
                .as_i64()
                .filter(|n| (0..=3).contains(n))
                .ok_or(Problem::Cursor)?;
            let seq = v["seq"]
                .as_i64()
                .filter(|n| *n >= 1)
                .ok_or(Problem::Cursor)?;
            if v["v"] != 1 {
                return Err(Problem::Cursor);
            }
            Ok((tier as i32, seq))
        })
        .transpose()?;
    visible(ctx, p).await?;
    let lower = f.q.to_ascii_lowercase();
    let n = lower.strip_prefix("req-").unwrap_or(&lower);
    let seq = if (1..=9).contains(&n.len())
        && !n.starts_with('0')
        && n.bytes().all(|b| b.is_ascii_digit())
    {
        n.parse::<i32>().ok()
    } else {
        None
    };
    let escaped = escaped(&f.q);
    Ok(sqlx::query(include_str!("requirements.sql"))
        .bind(p)
        .bind(&f.q)
        .bind(&f.status)
        .bind(seq)
        .bind(format!("{escaped}%"))
        .bind(format!("%{escaped}%"))
        .bind(after.map(|v| v.0))
        .bind(after.map(|v| v.1))
        .bind(f.limit as i64 + 1)
        .fetch_all(&mut *ctx.tx)
        .await?)
}

pub(super) async fn questions(
    ctx: &mut TenantScope,
    f: &Filters,
    token: Option<&Value>,
) -> Result<Vec<PgRow>, Problem> {
    let after: Option<Position> = token
        .cloned()
        .map(|v| serde_json::from_value(v).map_err(|_| Problem::Cursor))
        .transpose()?;
    if after
        .as_ref()
        .is_some_and(|p| crate::http::parsed_uuid(&p.id).is_none())
    {
        return Err(Problem::Cursor);
    }
    if let Some(p) = &f.project {
        visible(ctx, p).await?;
    }
    sqlx::query(include_str!("questions.sql"))
        .bind(&ctx.tenant)
        .bind(format!("%{}%", escaped(&f.q)))
        .bind(&f.project)
        .bind(&f.status)
        .bind(after.as_ref().map(|p| &p.ts))
        .bind(after.as_ref().map(|p| &p.id))
        .bind(f.limit as i64 + 1)
        .fetch_all(&mut *ctx.tx)
        .await
        .map_err(cursor_error)
}

struct RankedPosition<'a> {
    tier: i32,
    ts: &'a str,
    id: &'a str,
    path: Option<&'a str>,
}
impl<'a> RankedPosition<'a> {
    fn parse(v: &'a Value, files: bool) -> Result<Self, Problem> {
        if v["v"] != 1 {
            return Err(Problem::Cursor);
        }
        let tier = v["tier"]
            .as_i64()
            .filter(|n| (0..=2).contains(n))
            .ok_or(Problem::Cursor)? as i32;
        let ts = v["ts"]
            .as_str()
            .filter(|s| {
                chrono::DateTime::parse_from_rfc3339(s).is_ok()
                    || chrono::DateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f%#z").is_ok()
            })
            .ok_or(Problem::Cursor)?;
        let id = v[if files { "run" } else { "id" }]
            .as_str()
            .filter(|s| parsed_uuid(s).is_some())
            .ok_or(Problem::Cursor)?;
        let path = if files {
            Some(v["path"].as_str().ok_or(Problem::Cursor)?)
        } else {
            None
        };
        Ok(Self { tier, ts, id, path })
    }
}
pub(super) async fn signals(
    ctx: &mut TenantScope,
    f: &Filters,
    token: Option<&Value>,
) -> Result<Vec<PgRow>, Problem> {
    let after = token.map(|v| RankedPosition::parse(v, false)).transpose()?;
    if let Some(company) = &f.company {
        ensure_company(&mut ctx.tx, company).await?;
    }
    let pattern = escaped(&f.q);
    sqlx::query(include_str!("signals.sql"))
        .bind(&ctx.tenant)
        .bind(&f.q)
        .bind(parsed_uuid(&f.q).map(|id| id.to_string()))
        .bind(format!("{pattern}%"))
        .bind(format!("%{pattern}%"))
        .bind(&f.company)
        .bind(&f.status)
        .bind(&f.severity)
        .bind(after.as_ref().map(|p| p.tier))
        .bind(after.as_ref().map(|p| p.ts))
        .bind(after.as_ref().map(|p| p.id))
        .bind(f.limit as i64 + 1)
        .fetch_all(&mut *ctx.tx)
        .await
        .map_err(cursor_error)
}
pub(super) async fn files(
    ctx: &mut TenantScope,
    f: &Filters,
    token: Option<&Value>,
) -> Result<Vec<PgRow>, Problem> {
    let after = token.map(|v| RankedPosition::parse(v, true)).transpose()?;
    if let Some(p) = &f.project {
        visible(ctx, p).await?;
    }
    if let Some(repo) = &f.repository {
        sqlx::query("SELECT 1 FROM repositories WHERE id=$1::text::uuid")
            .bind(repo)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .ok_or(Problem::Missing)?;
    }
    let pattern = escaped(&f.q.chars().rev().collect::<String>());
    sqlx::query(include_str!("files.sql"))
        .bind(&ctx.tenant)
        .bind(format!("{pattern}%"))
        .bind(&f.q)
        .bind(&f.project)
        .bind(&f.repository)
        .bind(&f.last)
        .bind(after.as_ref().map(|p| p.tier))
        .bind(after.as_ref().map(|p| p.ts))
        .bind(after.as_ref().map(|p| p.id))
        .bind(after.as_ref().and_then(|p| p.path))
        .bind(f.limit as i64 + 1)
        .bind(runs::PAGE_SIZE as i32)
        .fetch_all(&mut *ctx.tx)
        .await
        .map_err(cursor_error)
}

pub(super) async fn runs(
    ctx: &mut TenantScope,
    f: &Filters,
    token: Option<&Value>,
) -> Result<Vec<PgRow>, Problem> {
    let after = token.map(|v| RankedPosition::parse(v, false)).transpose()?;
    if let Some(p) = &f.project {
        visible(ctx, p).await?;
    }
    let pattern = escaped(&f.q);
    sqlx::query(include_str!("runs.sql"))
        .bind(&ctx.tenant)
        .bind(&f.q)
        .bind(format!("{pattern}%"))
        .bind(format!("%{pattern}%"))
        .bind(&f.project)
        .bind(&f.status)
        .bind(&f.cause)
        .bind(&f.test_result)
        .bind(after.as_ref().map(|p| p.tier))
        .bind(after.as_ref().map(|p| p.ts))
        .bind(after.as_ref().map(|p| p.id))
        .bind(f.limit as i64 + 1)
        .bind(runs::PAGE_SIZE as i32)
        .bind(&run::RESULTS[..run::RESULTS.len() - 1])
        .fetch_all(&mut *ctx.tx)
        .await
        .map_err(cursor_error)
}
