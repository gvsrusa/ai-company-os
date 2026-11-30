use super::*;
use chrono::{DateTime, Datelike, Months, SecondsFormat, TimeZone, Utc};

pub(super) struct Period {
    pub(super) month: String,
    pub(super) start: DateTime<Utc>,
    pub(super) end: DateTime<Utc>,
    pub(super) active: bool,
}
impl Period {
    pub(super) fn new(month: Option<&str>) -> Result<Self, Problem> {
        let now = Utc::now();
        let (year, month) = match month {
            None => (now.year(), now.month()),
            Some(s) => {
                if s.len() != 7
                    || s.as_bytes()[4] != b'-'
                    || !s
                        .bytes()
                        .enumerate()
                        .all(|(i, c)| i == 4 || c.is_ascii_digit())
                {
                    return Err(input::invalid(vec![issue(
                        "month",
                        "Use a month as YYYY-MM.",
                    )]));
                }
                let year = s[..4].parse().map_err(|_| Problem::Internal)?;
                let month = s[5..].parse().map_err(|_| Problem::Internal)?;
                (year, month)
            }
        };
        let start = Utc
            .with_ymd_and_hms(year, month, 1, 0, 0, 0)
            .single()
            .ok_or_else(|| input::invalid(vec![issue("month", "Use a month as YYYY-MM.")]))?;
        let end = start
            .checked_add_months(Months::new(1))
            .ok_or(Problem::Internal)?;
        Ok(Self {
            month: format!("{year:04}-{month:02}"),
            start,
            end,
            active: start <= now && now < end,
        })
    }
    pub(super) fn header(&self) -> Value {
        let iso = |t: DateTime<Utc>| {
            if t.year() == 10000 {
                format!("+010000{}", t.format("-%m-%dT00:00:00.000Z"))
            } else {
                t.to_rfc3339_opts(SecondsFormat::Millis, true)
            }
        };
        json!({"month":self.month,"periodStart":iso(self.start),"periodEnd":iso(self.end),"inProgress":self.active})
    }
}
pub(super) fn reporting_period(
    raw: &str,
    drill: bool,
) -> Result<(Period, Option<String>), Problem> {
    let fields = query::fields(raw);
    let mut errors = Vec::new();
    let month = fields.get("month").and_then(Value::as_str);
    if fields.contains_key("month") && month.is_none() {
        errors.push(issue(
            "month",
            "Invalid input: expected string, received array",
        ));
    }
    let period = Period::new(month);
    if period.is_err() {
        errors.push(issue("month", "Use a month as YYYY-MM."));
    }
    let project = fields.get("projectId").and_then(Value::as_str);
    if drill && fields.contains_key("projectId") {
        if let Some(p) = project {
            if !crate::resources::valid_dto_uuid(p) {
                errors.push(issue("projectId", "Invalid UUID"));
            }
        } else {
            errors.push(issue(
                "projectId",
                "Invalid input: expected string, received array",
            ));
        }
    }
    input::check_keys(
        &fields,
        if drill {
            &["month", "projectId"]
        } else {
            &["month"]
        },
        &mut errors,
    );
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok((period?, project.map(str::to_owned)))
}

pub(super) async fn month(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(tenant): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, Some(&tenant), "run.read").await?;
        let (period, _) = reporting_period(raw.as_deref().unwrap_or(""), false)?;
        let rows: Vec<String> = sqlx::query_scalar(include_str!("month.sql"))
            .bind(period.start)
            .bind(period.end)
            .bind(format!("{}-01", period.month))
            .fetch_all(&mut *ctx.tx)
            .await?;
        let items = rows
            .iter()
            .map(|r| parse(r))
            .collect::<Result<Vec<_>, _>>()?;
        let mut totals = json!({});
        for key in [
            "runs",
            "costMicros",
            "runsWithoutCost",
            "planningRuns",
            "planningCostMicros",
            "planningRunsWithoutCost",
            "totalCostMicros",
        ] {
            totals[key] = json!(
                items
                    .iter()
                    .try_fold(0.0, |sum, item| item[key].as_f64().map(|v| sum + v))
                    .ok_or(Problem::Internal)?
            );
        }
        ctx.tx.commit().await?;
        let mut body = period.header();
        body["items"] = json!(items);
        body["totals"] = totals;
        body["generatedAt"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
        Ok::<_, Problem>(Entity(body).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

pub(super) async fn target(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    req: Request,
) -> Response {
    set_target(&app, &id, &key, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

pub(super) fn micros(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    errors: &mut Vec<Value>,
) -> Option<i64> {
    let v = obj.get(field);
    if v == Some(&Value::Null) {
        return None;
    }
    let Some(n) = v.and_then(Value::as_f64) else {
        errors.push(issue(
            field,
            &format!("Invalid input: expected number, received {}", type_name(v)),
        ));
        return None;
    };
    if n.fract() != 0.0 {
        errors.push(issue(field, "Invalid input: expected int, received number"));
        return None;
    }
    const MAX: f64 = 9_007_199_254_740_991.0;
    if n.abs() > MAX {
        errors.push(issue(
            field,
            if n < 0.0 {
                "Too small: expected int to be >=-9007199254740991"
            } else {
                "Too big: expected int to be <=9007199254740991"
            },
        ));
    }
    if n < 0.0 {
        errors.push(issue(field, "Too small: expected number to be >=0"));
    }
    if n > MAX {
        errors.push(issue(
            field,
            "Too big: expected number to be <=9007199254740991",
        ));
    }
    Some(n as i64)
}
async fn set_target(
    app: &App,
    id: &RequestId,
    key: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let key = uuid_param("projectId", key)?;
    let expected = write::expected_or_zero(req.headers())?;
    let obj = input::object(&req)?;
    let mut errors = Vec::new();
    let value = micros(obj, "monthlyTargetMicros", &mut errors);
    input::check_keys(obj, &["monthlyTargetMicros"], &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let company: String = sqlx::query_scalar(
        "SELECT company_id::text FROM projects WHERE id=$1::text::uuid FOR UPDATE",
    )
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let previous:Option<(i32,Option<i64>)>=sqlx::query_as("SELECT version,monthly_target_micros FROM project_spend_targets WHERE project_id=$1::text::uuid FOR UPDATE").bind(&key).fetch_optional(&mut *ctx.tx).await?;
    if i64::from(previous.map(|r| r.0).unwrap_or(0)) != expected {
        return Err(Problem::PreconditionFailed(
            "If-Match does not match the current version.",
            None,
        ));
    }
    if previous.is_some() {
        sqlx::query("UPDATE project_spend_targets SET monthly_target_micros=$2,updated_by=$3::text::uuid WHERE project_id=$1::text::uuid").bind(&key).bind(value).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    } else {
        sqlx::query("INSERT INTO project_spend_targets (tenant_id,company_id,project_id,monthly_target_micros,created_by,updated_by)
            VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::uuid,$5::text::uuid)")
            .bind(&ctx.tenant).bind(&company).bind(&key).bind(value).bind(&ctx.user).execute(&mut *ctx.tx).await?;
    }
    let raw:String=sqlx::query_scalar(r#"SELECT json_build_object('projectId',project_id,'companyId',company_id,'monthlyTargetMicros',monthly_target_micros,'version',version,
        'updatedBy',updated_by,'updatedAt',to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text FROM project_spend_targets WHERE project_id=$1::text::uuid"#)
        .bind(&key).fetch_one(&mut *ctx.tx).await?;
    let view = parse(&raw)?;
    Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:"project",version:1}
        .record(&mut ctx.tx,"project_spend_target.updated","ProjectSpendTargetUpdated",
            json!({"from":expected,"to":view["version"],"previousTargetMicros":previous.and_then(|r|r.1),"monthlyTargetMicros":value}),
            json!({"companyId":company,"projectId":key,"monthlyTargetMicros":value})).await?;
    ctx.tx.commit().await?;
    Ok(write::versioned(view))
}
