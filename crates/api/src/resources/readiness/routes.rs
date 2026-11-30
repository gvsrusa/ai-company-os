use super::*;
use aicos_models::routing::{self, Stats};

pub(super) async fn models(
    tx: &mut Tx,
    company: &str,
    routes: &[String],
    allowed: &[String],
    mode: &str,
) -> Result<Vec<String>, Problem> {
    let configured: Vec<_> = routes
        .iter()
        .filter(|r| allowed.contains(r))
        .cloned()
        .collect();
    if mode == "ordered" {
        return Ok(if routes.first().is_some_and(|r| allowed.contains(r)) {
            configured
        } else {
            vec![]
        });
    }
    let names: Vec<Vec<u16>> = configured
        .iter()
        .map(|s| s.encode_utf16().collect())
        .collect();
    let keys: HashMap<&str, &[u16]> = configured
        .iter()
        .zip(&names)
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();
    let mut stats = HashMap::new();
    for row in sqlx::query(include_str!("routes.sql"))
        .bind(company)
        .bind(&configured)
        .fetch_all(&mut **tx)
        .await?
    {
        stats.insert(
            *keys
                .get(row.try_get::<&str, _>("route")?)
                .ok_or(Problem::Internal)?,
            Stats {
                samples: row.try_get("samples")?,
                success: row.try_get("success")?,
                latency: row.try_get("latency")?,
                cost: row.try_get("cost")?,
                reviews: row.try_get("reviews")?,
                acceptance: row.try_get("acceptance")?,
            },
        );
    }
    Ok(
        routing::order(names.iter().map(Vec::as_slice), true, &stats)
            .into_iter()
            .map(String::from_utf16_lossy)
            .collect(),
    )
}
pub(in crate::resources) fn dollars(micros: i64) -> String {
    let amount = micros.unsigned_abs();
    let sign = if micros < 0 { "-" } else { "" };
    let whole = amount / 1_000_000;
    let fraction = format!("{:06}", amount % 1_000_000);
    let frac = fraction.trim_end_matches('0');
    if frac.is_empty() {
        format!("{sign}${whole}")
    } else {
        format!("{sign}${whole}.{frac}")
    }
}
pub(super) struct Cost<'a> {
    pub company: &'a str,
    pub project: &'a str,
    pub agent: &'a str,
    pub private: bool,
    pub budget: i64,
}
pub(super) async fn spend(
    tx: &mut Tx,
    scope: Cost<'_>,
    routes: &[String],
    reasons: &mut Vec<Value>,
) -> Result<(), Problem> {
    let active = spend_limit(tx, scope.project).await?;
    if active.is_none() && !scope.private {
        return Ok(());
    }
    let paid = paid_routes(tx, scope.company, routes).await?;
    let agent = scope.agent;
    if scope.private && !paid.is_empty() {
        let names = paid.join(", ");
        if active.is_some() {
            reasons.push(reason("pool_paid_route_capped",true,format!("This project has a hard spend limit, and {agent} runs on a private worker pool with the paid model {names}. Paid calls on a private pool cannot be bounded in advance, so they are refused; use a free local model on the pool, or the platform worker.")));
        } else {
            let budget = dollars(scope.budget);
            reasons.push(reason("pool_paid_route_unbounded",true,format!("{agent} runs on a private worker pool with the paid model {names}. Every run has a cost budget ({budget}), and a paid call on a private pool cannot be bounded in advance (a pool job may run more than once), so it would be refused before sending; use a free local model on the pool, or the platform worker.")));
        }
    } else if let Some(row) = active {
        let month: &str = row.try_get("month")?;
        let limit: i64 = row.try_get("limit_micros")?;
        let settled: i64 = row.try_get("settled")?;
        let held: i64 = row.try_get("held")?;
        let available = limit - settled - held;
        if !paid.is_empty() && available <= 0 {
            reasons.push(reason("spend_limit_exhausted",true,format!("This project's hard spend limit of {} for {month} is used up ({} settled, {} held). Raise the limit on the Usage page or wait for the next month.",dollars(limit),dollars(settled),dollars(held))));
        } else {
            reasons.push(reason("spend_limit_active",false,format!("This project has a hard spend limit: {} of {} is left for {month}. Each paid call reserves its upper bound first and is refused if it does not fit.",dollars(available),dollars(limit))));
        }
    }
    Ok(())
}

pub(in crate::resources) async fn spend_limit(
    tx: &mut Tx,
    project: &str,
) -> Result<Option<PgRow>, Problem> {
    Ok(sqlx::query("SELECT to_char(date_trunc('month',now() AT TIME ZONE 'UTC'),'YYYY-MM') AS month,
            l.limit_micros,coalesce(m.settled_micros,0)::bigint AS settled,coalesce(m.held_micros,0)::bigint AS held
        FROM project_spend_limits l LEFT JOIN project_spend_months m ON m.project_id=l.project_id AND m.month=date_trunc('month',now() AT TIME ZONE 'UTC')::date
        WHERE l.project_id=$1::text::uuid AND l.effective_month<=date_trunc('month',now() AT TIME ZONE 'UTC')::date")
        .bind(project).fetch_optional(&mut **tx).await?)
}

pub(in crate::resources) fn endpoint_alias(route: &str) -> Option<&str> {
    let (alias, model) = route.strip_prefix("openai-compatible:")?.split_once(':')?;
    let valid = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    ((2..=40).contains(&alias.len())
        && valid(alias.as_bytes()[0])
        && alias.bytes().all(|c| valid(c) || c == b'-')
        && !model.is_empty()
        && !model.contains(['\n', '\r', '\u{2028}', '\u{2029}']))
    .then_some(alias)
}

pub(in crate::resources) async fn paid_routes(
    tx: &mut Tx,
    company: &str,
    routes: &[String],
) -> Result<Vec<String>, Problem> {
    let requested: Vec<_> = routes.iter().filter_map(|r| endpoint_alias(r)).collect();
    if requested.is_empty() {
        return Ok(vec![]);
    }
    let aliases:Vec<String>=sqlx::query_scalar("SELECT alias FROM model_endpoints WHERE company_id=$1::text::uuid AND alias=ANY($2) AND (price_per_1k_prompt_micros>0 OR price_per_1k_completion_micros>0)")
        .bind(company).bind(requested).fetch_all(&mut **tx).await?;
    Ok(routes
        .iter()
        .filter(|r| endpoint_alias(r).is_some_and(|alias| aliases.iter().any(|v| v == alias)))
        .cloned()
        .collect())
}
