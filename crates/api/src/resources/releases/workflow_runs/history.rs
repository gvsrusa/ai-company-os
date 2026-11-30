use super::*;
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap},
    time::Duration,
};

type Key = (u64, i32);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    run_id: String,
    attempt: i32,
    outcome: &'static str,
    build_id: Option<String>,
    reason: Option<String>,
}

pub(in crate::resources::releases) fn post(build: bool) -> MethodRouter<App> {
    axum::routing::post(
        move |State(app): State<App>,
              Extension(id): Extension<RequestId>,
              headers: HeaderMap,
              Path(key): Path<String>| async move {
            load(&app, &id, &headers, &key, build)
                .await
                .unwrap_or_else(|p| p.response(&id))
        },
    )
}
fn valid_id(id: &str) -> Option<u64> {
    if id.len() > 19 || id.starts_with('0') || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    id.parse().ok()
}
fn halt(repo: &Repository, e: &ReadError) -> String {
    let message = e.message();
    let detail = if e.status() == 401 {
        format!("GitHub refused the credential ({message}); reconnect GitHub, then load again.")
    } else {
        let when = if matches!(e.status(), 403 | 429) {
            " once the rate limit resets"
        } else {
            ""
        };
        format!("GitHub stopped answering ({message}); load again later to continue{when}.")
    };
    repo.clean(detail, 300)
}

async fn load(
    app: &App,
    id: &RequestId,
    headers: &HeaderMap,
    key: &str,
    build: bool,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let key = uuid_param(if build { "buildId" } else { "deploymentId" }, key)?;
    let (repository, revision): (String, String) = sqlx::query_as(if build {
        "SELECT repository_id::text,revision FROM builds WHERE id=$1::text::uuid"
    } else {
        "SELECT repository_id::text,revision FROM deployments WHERE id=$1::text::uuid"
    })
    .bind(&key)
    .fetch_optional(&mut *ctx.tx)
    .await?
    .ok_or(Problem::Missing)?;
    let repo = Repository::load(app, &mut ctx, &repository).await?;
    let known:Vec<(String,String,Option<i32>)>=sqlx::query_as("SELECT id::text,external_id,run_attempt FROM builds WHERE repository_id=$1::text::uuid AND source='github_actions' AND revision=$2 AND external_id IS NOT NULL")
        .bind(&repository).bind(&revision).fetch_all(&mut *ctx.tx).await?;
    let prior:Vec<(String,i32)>=sqlx::query_as("SELECT a->>'runId',(a->>'attempt')::int FROM (SELECT attempts FROM ci_history_loads WHERE repository_id=$1::text::uuid AND revision=$2 ORDER BY created_at DESC,id DESC LIMIT 1) h
        CROSS JOIN LATERAL jsonb_array_elements(h.attempts) a WHERE a->>'outcome' IN ('missing','refused','mismatch')")
        .bind(&repository).bind(&revision).fetch_all(&mut *ctx.tx).await?;
    let gapped: HashSet<Key> = prior
        .into_iter()
        .filter_map(|(id, n)| Some((valid_id(&id)?, n)))
        .collect();
    ctx.tx.commit().await?;
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut stopped = None;
    let mut requests = 1i32;
    let mut observed = BTreeMap::<Key, Run>::new();
    let mut latest = BTreeMap::<u64, i32>::new();
    let mut recorded_by = HashMap::new();
    for (build, id, attempt) in known {
        if let Some(id) = valid_id(&id) {
            let top = latest.entry(id).or_default();
            *top = (*top).max(attempt.unwrap_or(1));
            if let Some(n) = attempt {
                recorded_by.insert((id, n), build);
            }
        }
    }
    let listing = match repo.list(app, &revision, 5, deadline).await {
        Ok(r) => {
            requests = r.pages.max(1) as i32;
            let dto = json!({"coverage":r.coverage(),"pages":r.pages,"runs":r.runs.len(),"reason":r.reason.map(|m|repo.clean(format!("GitHub’s listing was not read completely: {m}."),300))});
            for run in r.runs {
                let top = latest.entry(run.id).or_default();
                *top = (*top).max(run.attempt);
                observed.insert((run.id, run.attempt), run);
            }
            dto
        }
        Err(ReadError::Json) => return Err(Problem::Internal),
        Err(e) => {
            if e.transient() || e.status() == 401 {
                stopped = Some(halt(&repo, &e));
            }
            json!({"coverage":"unavailable","pages":0,"runs":0,"reason":repo.clean(format!("GitHub refused to list workflow runs: {}.",e.message()),300)})
        }
    };
    let mut entries = BTreeMap::<Key, Entry>::new();
    let mut lookups = vec![];
    for (id, top) in latest {
        for n in 1.max(top - 99)..=top {
            let key = (id, n);
            let build_id = recorded_by.remove(&key);
            let outcome = if observed.contains_key(&key) {
                "listed"
            } else if build_id.is_some() {
                "already_recorded"
            } else {
                lookups.push(key);
                "not_read"
            };
            entries.insert(
                key,
                Entry {
                    run_id: id.to_string(),
                    attempt: n,
                    outcome,
                    build_id,
                    reason: None,
                },
            );
        }
    }
    lookups.sort_by_key(|k| gapped.contains(k));
    let mut budget_spent = false;
    for (id, n) in lookups {
        let e = entries.get_mut(&(id, n)).ok_or(Problem::Internal)?;
        if let Some(reason) = &stopped {
            e.reason = Some(reason.clone());
            continue;
        }
        if requests >= 30 || Instant::now() >= deadline {
            budget_spent = true;
            e.reason=Some("Not read: this load’s budget of 30 GitHub requests was spent; load again to continue.".into());
            continue;
        }
        requests += 1;
        match repo.attempt(app, &revision, id, n).await {
            Ok(AttemptRead::Mismatch(m)) => {
                e.outcome = "mismatch";
                e.reason = Some(repo.clean(format!("Not recorded: {m}."), 300));
            }
            Ok(AttemptRead::Run(run)) => {
                e.outcome = "fetched";
                observed.insert((id, n), run);
            }
            Err(ReadError::Json) => return Err(Problem::Internal),
            Err(err) if err.transient() || err.status() == 401 => {
                stopped = Some(halt(&repo, &err));
                e.reason = stopped.clone();
            }
            Err(err) if err.status() == 404 => {
                e.outcome = "missing";
                e.reason = Some(format!(
                    "GitHub has no record of attempt {n} of run {id} any more (deleted or past its retention); its result is unknown."
                ));
            }
            Err(err) => {
                e.outcome = "refused";
                e.reason = Some(repo.clean(
                    format!("GitHub refused the lookup: {}.", err.message()),
                    300,
                ));
            }
        }
    }
    let time =
        DateTime::from_timestamp_millis(Utc::now().timestamp_millis()).ok_or(Problem::Internal)?;
    let mut ctx = scope(app, headers, None, "integration.manage").await?;
    let (mut recorded, mut updated) = (0i32, 0i32);
    for (k, run) in observed {
        let (build, change) = run
            .store(&mut ctx.tx, &ctx.user, &ctx.tenant, &repo, time)
            .await?;
        if let Some(entry) = entries.get_mut(&k) {
            entry.build_id = Some(build);
        }
        recorded += i32::from(change == "recorded");
        updated += i32::from(change == "updated");
    }
    let mut entries: Vec<_> = entries.into_values().collect();
    let count = |outcome| entries.iter().filter(|e| e.outcome == outcome).count();
    let (not_read, fetched, gaps) = (
        count("not_read"),
        count("fetched"),
        count("missing") + count("refused") + count("mismatch"),
    );
    let result = if not_read > 0 {
        if budget_spent && stopped.is_none() {
            "budget_exhausted"
        } else {
            "interrupted"
        }
    } else if gaps > 0 {
        "gaps"
    } else {
        "complete"
    };
    let mut stored = serde_json::to_string(&entries).map_err(|_| Problem::Internal)?;
    if stored.encode_utf16().count() > 250000 {
        entries.retain(|e| e.outcome != "already_recorded");
        stored = serde_json::to_string(&entries).map_err(|_| Problem::Internal)?;
    }
    let load:String=sqlx::query_scalar("INSERT INTO ci_history_loads(tenant_id,company_id,application_id,repository_id,build_id,deployment_id,revision,result,listing,attempts,requests,recorded,updated,loaded_by,observed_at)
        VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,$6::text::uuid,$7,$8,$9::text::jsonb,$10::text::jsonb,$11,$12,$13,$14::text::uuid,$15) RETURNING id::text")
        .bind(&ctx.tenant).bind(&repo.company).bind(&repo.application).bind(&repository).bind(build.then_some(&key)).bind((!build).then_some(&key)).bind(&revision).bind(result).bind(listing.to_string())
        .bind(stored).bind(requests).bind(recorded).bind(updated).bind(&ctx.user).bind(time).fetch_one(&mut *ctx.tx).await?;
    audit(&mut ctx.tx,&Change{tenant:&ctx.tenant,user:&ctx.user,id,key:&key,kind:if build{"build"}else{"deployment"},version:1},None,"build.ci_history_loaded","BuildCiHistoryLoaded",
        json!({"loadId":load,"repositoryId":repository,"revision":revision,"result":result,"listing":listing["coverage"],"requests":requests,"recorded":recorded,"updated":updated,"fetched":fetched,"gaps":gaps,"notRead":not_read})).await?;
    let dto: String = sqlx::query_scalar(concat!(
        include_str!("../history_rows.sql"),
        " FROM ci_history_loads h WHERE h.id=$1::text::uuid"
    ))
    .bind(load)
    .fetch_one(&mut *ctx.tx)
    .await?;
    let mut dto: Value = serde_json::from_str(&dto).map_err(|_| Problem::Internal)?;
    dto["builds"] = json!(docs(
        sqlx::query_scalar(concat!(
            include_str!("../build_rows.sql"),
            " WHERE repository_id=$1::text::uuid AND revision=$2 ORDER BY created_at DESC LIMIT 200"
        ))
        .bind(repository)
        .bind(revision)
        .fetch_all(&mut *ctx.tx)
        .await?
    )?);
    ctx.tx.commit().await?;
    Ok(Entity(dto).into_response())
}
