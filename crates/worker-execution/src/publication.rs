use crate::{
    JobError,
    repository::{Repository, encode, sha},
};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

fn cancelled(repo: &Repository) -> Result<(), JobError> {
    if repo.cancel.is_cancelled() {
        Err(JobError::new("PoolJobFailed", "the lease ended"))
    } else {
        Ok(())
    }
}
async fn branch(repo: &Repository<'_>, name: &str) -> Result<Option<Value>, JobError> {
    let path = name.split('/').map(encode).collect::<Vec<_>>().join("/");
    let res = repo
        .request(Method::GET, &format!("git/ref/heads/{path}"), None)
        .await?;
    if res.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let v = repo.decode(res).await?;
    if v["ref"] != format!("refs/heads/{name}") {
        return Ok(None);
    }
    let head = sha(&v["object"]["sha"])?;
    let c = repo.get(&format!("git/commits/{head}")).await?;
    let parents = c["parents"]
        .as_array()
        .ok_or_else(|| JobError::provider("malformed commit", true))?
        .iter()
        .map(|p| sha(&p["sha"]))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some(
        json!({"branchSha":head,"treeSha":sha(&c["tree"]["sha"])?,"parents":parents}),
    ))
}
async fn pulls(repo: &Repository<'_>, branch: &str) -> Result<Vec<Value>, JobError> {
    let mut query = reqwest::Url::parse("https://api.github.com").unwrap();
    query
        .query_pairs_mut()
        .append_pair("state", "all")
        .append_pair("per_page", "100")
        .append_pair("sort", "created")
        .append_pair("direction", "desc")
        .append_pair("head", &format!("{}:{branch}", repo.owner));
    let rows = repo
        .get(&format!("pulls?{}", query.query().unwrap()))
        .await?;
    let name = format!("{}/{}", repo.owner, repo.name);
    Ok(rows
        .as_array()
        .ok_or_else(|| JobError::provider("malformed pull request list", true))?
        .iter()
        .filter(|v| {
            v["head"]["ref"] == branch
                && v["head"]["repo"]["full_name"]
                    .as_str()
                    .is_none_or(|n| n.eq_ignore_ascii_case(&name))
        })
        .cloned()
        .collect())
}
pub async fn verified(
    repo: &Repository<'_>,
    base: &str,
    branch_name: &str,
    base_branch: &str,
    changes: &[Value],
    message: &str,
    mut create: Value,
) -> Result<Value, JobError> {
    cancelled(repo)?;
    let mutation = repo.mutations.sent("treeWithChanges");
    let tree = repo.create_tree(base, changes).await?;
    repo.mutations.acknowledge(mutation);
    let before = branch(repo, branch_name).await?;
    let found = before.is_some();
    let head = if let Some(head) = before {
        head
    } else {
        cancelled(repo)?;
        let m = repo.mutations.sent("commitToNewBranch");
        let commit = sha(&repo
            .json(
                Method::POST,
                "git/commits",
                Some(&json!({"message":message,"tree":tree,"parents":[base]})),
            )
            .await?["sha"])?;
        let resp = repo
            .request(
                Method::POST,
                "git/refs",
                Some(&json!({"ref":format!("refs/heads/{branch_name}"),"sha":commit})),
            )
            .await?;
        let collision = resp.status() == StatusCode::UNPROCESSABLE_ENTITY;
        if !collision {
            repo.decode(resp).await?;
        }
        let h = branch(repo, branch_name).await?.ok_or_else(|| {
            JobError::provider("the run branch is missing right after it was created", true)
        })?;
        repo.mutations.acknowledge(m);
        h
    };
    let expected = json!({"baseSha":base,"treeSha":tree,"baseBranch":base_branch});
    let conflict = |kind: &str, pr: Value| {
        let mut observed = head.clone();
        observed["pullRequest"] = pr;
        json!({"status":"conflict","conflict":{"kind":kind,"branch":branch_name,"expected":expected,"observed":observed}})
    };
    if head["parents"] != json!([base]) {
        return Ok(conflict("branch_other_parent", Value::Null));
    }
    if head["treeSha"] != tree {
        return Ok(conflict("branch_other_tree", Value::Null));
    }
    let evaluate = |list: &[Value], recovered: bool| -> Result<Option<Value>, JobError> {
        let mut best = None;
        for p in list {
            let n = p["number"]
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or_else(|| JobError::provider("malformed pull request", true))?;
            let url = p["html_url"]
                .as_str()
                .ok_or_else(|| JobError::provider("malformed pull request", true))?;
            let state = if !p["merged_at"].is_null() {
                "merged"
            } else if p["state"] == "open" {
                "open"
            } else {
                "closed"
            };
            let full = format!("{}/{}", repo.owner, repo.name);
            let expected_url = format!("https://github.com/{full}/pull/{n}");
            let problem = if !url.eq_ignore_ascii_case(&expected_url)
                || p["head"]["repo"]["full_name"]
                    .as_str()
                    .is_some_and(|s| !s.eq_ignore_ascii_case(&full))
            {
                Some((3, "pull_request_other_repository"))
            } else if state == "closed" {
                Some((0, "pull_request_closed"))
            } else if p["base"]["ref"] != base_branch {
                Some((1, "pull_request_retargeted"))
            } else if p["head"]["sha"] != head["branchSha"] || p["head"]["ref"] != branch_name {
                Some((2, "pull_request_head_moved"))
            } else {
                None
            };
            if let Some((rank, kind)) = problem {
                if best.as_ref().is_none_or(|(r, _)| rank < *r) {
                    best = Some((
                        rank,
                        conflict(
                            kind,
                            json!({"number":n,"url":url,"state":state,"headSha":sha(&p["head"]["sha"])?,"baseBranch":p["base"]["ref"]}),
                        ),
                    ))
                }
            } else {
                return Ok(Some(
                    json!({"status":"published","commitSha":head["branchSha"],"treeSha":tree,"recovered":recovered,"pr":{"number":n,"url":url,"state":state}}),
                ));
            }
        }
        Ok(best.map(|(_, v)| v))
    };
    if let Some(v) = evaluate(&pulls(repo, branch_name).await?, true)? {
        return Ok(v);
    }
    create["head"] = branch_name.into();
    create["base"] = base_branch.into();
    cancelled(repo)?;
    let m = repo.mutations.sent("openPullRequest");
    let res = repo.request(Method::POST, "pulls", Some(&create)).await?;
    if res.status() == StatusCode::UNPROCESSABLE_ENTITY
        && let Some(v) = evaluate(&pulls(repo, branch_name).await?, true)?
    {
        return Ok(v);
    }
    let opened = repo.decode(res).await?;
    repo.mutations.acknowledge(m);
    evaluate(&[opened], found)?.ok_or_else(|| JobError::provider("malformed pull request", true))
}
