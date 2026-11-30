use super::*;
use std::collections::BTreeSet;

const THRESHOLD: f32 = 0.45;

pub(super) async fn list(tx: &mut Tx, company: &str) -> Result<Value, Problem> {
    let rows = sqlx::query(include_str!("candidates.sql"))
        .bind(company)
        .bind(THRESHOLD)
        .fetch_all(&mut **tx)
        .await?;
    let mut adj = vec![Vec::new(); rows.len()];
    for (a, row) in rows.iter().enumerate() {
        for b in row.try_get::<Vec<i32>, _>("neighbors")? {
            let b = b as usize;
            adj[a].push(b);
            adj[b].push(a);
        }
    }

    let mut visited = vec![false; rows.len()];
    let mut groups = Vec::new();
    for start in 0..rows.len() {
        if visited[start] {
            continue;
        }
        let mut stack = vec![start];
        let mut members = vec![];
        visited[start] = true;
        while let Some(a) = stack.pop() {
            members.push(a);
            for &b in &adj[a] {
                if !visited[b] {
                    visited[b] = true;
                    stack.push(b);
                }
            }
        }
        if members.len() < 3 {
            continue;
        }
        members.sort_unstable();
        let mut requests = Vec::with_capacity(members.len());
        let mut providers = BTreeSet::new();
        let mut consumers = BTreeSet::new();
        let mut minimum = 1.0_f64;
        for i in members {
            let row = &rows[i];
            let provider = row.try_get::<&str, _>("provider_application_id")?;
            let consumer = row.try_get::<&str, _>("consumer_application_id")?;
            providers.insert(provider);
            consumers.insert(consumer);
            if let Some(score) = row.try_get::<Option<f64>, _>("minimum")? {
                minimum = minimum.min(score);
            }
            requests.push(json!({"id":row.try_get::<&str,_>("id")?, "title":row.try_get::<&str,_>("title")?,
                "requestedOutcome":row.try_get::<&str,_>("requested_outcome")?, "state":row.try_get::<&str,_>("state")?,
                "providerApplicationId":provider,"consumerApplicationId":consumer}));
        }
        if providers.len() >= 2 {
            groups.push((std::cmp::Reverse(requests.len()), requests[0]["id"].as_str().ok_or(Problem::Internal)?.to_owned(),
                json!({"requests":requests,"providerApplicationIds":providers,"consumerApplicationIds":consumers,
                    "minSimilarity":(minimum*1000.0).round()/1000.0})));
        }
    }
    groups.sort_unstable_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    Ok(json!({"threshold":0.45,"groups":groups.into_iter().map(|(_,_,g)|g).collect::<Vec<_>>()}))
}
