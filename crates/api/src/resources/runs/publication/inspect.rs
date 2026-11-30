use super::*;
use crate::resources::{
    connections,
    repositories::github::{self, ReadError},
};
use reqwest::{Client, Url};

fn sha(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn malformed(what: &str) -> ReadError {
    ReadError::Http(
        reqwest::StatusCode::BAD_GATEWAY,
        format!("malformed {what}"),
        true,
    )
}

struct Reader<'a> {
    client: &'a Client,
    base: Url,
    token: &'a str,
}
impl Reader<'_> {
    async fn read(&self, path: &str) -> Result<Value, ReadError> {
        github::request(
            self.client,
            self.base.join(path).map_err(|_| ReadError::Json)?,
            self.token,
        )
        .await
    }
    async fn branch(&self, branch: &str) -> Result<Option<Value>, ReadError> {
        let r = match self.read(&format!("git/ref/heads/{branch}")).await {
            Err(e) if e.status() == 404 => return Ok(None),
            other => other?,
        };
        if r["ref"] != format!("refs/heads/{branch}") {
            return Ok(None);
        }
        let id = sha(&r["object"]["sha"]).ok_or_else(|| malformed("branch reference"))?;
        let c = self.read(&format!("git/commits/{id}")).await?;
        let tree = sha(&c["tree"]["sha"]).ok_or_else(|| malformed("commit"))?;
        let parents = c["parents"]
            .as_array()
            .and_then(|a| a.iter().map(|p| sha(&p["sha"])).collect::<Option<Vec<_>>>())
            .ok_or_else(|| malformed("commit"))?;
        Ok(Some(json!({"sha":id,"treeSha":tree,"parents":parents})))
    }
    async fn pulls(
        &self,
        t: &Target,
        head: Option<&str>,
        out: &mut Value,
    ) -> Result<Option<&'static str>, ReadError> {
        let mut url = self
            .base
            .join("pulls?state=all&per_page=100&sort=created&direction=desc")
            .map_err(|_| ReadError::Json)?;
        url.query_pairs_mut()
            .append_pair("head", &format!("{}:{}", t.owner, t.branch));
        let list = github::request(self.client, url, self.token).await?;
        let full = format!("{}/{}", t.owner, t.name);
        let mut shown = None;
        let mut count = 0;
        for p in list
            .as_array()
            .ok_or_else(|| malformed("pull request list"))?
        {
            if p["head"]["ref"] != t.branch
                || p["head"]["repo"]["full_name"]
                    .as_str()
                    .is_some_and(|s| !s.eq_ignore_ascii_case(&full))
            {
                continue;
            }
            count += 1;
            let number = p["number"]
                .as_i64()
                .ok_or_else(|| malformed("pull request"))?;
            let url = p["html_url"]
                .as_str()
                .ok_or_else(|| malformed("pull request"))?;
            let state = if p["merged_at"].as_str().is_some_and(|s| !s.is_empty()) {
                "merged"
            } else if p["state"] == "open" {
                "open"
            } else {
                "closed"
            };
            let branch = p["base"]["ref"]
                .as_str()
                .ok_or_else(|| malformed("pull request"))?;
            let commit = p["head"]["sha"]
                .as_str()
                .ok_or_else(|| malformed("pull request"))?;
            let (rank, outcome) =
                if !url.eq_ignore_ascii_case(&format!("https://github.com/{full}/pull/{number}")) {
                    (4, "pull_request_other_repository")
                } else if state == "closed" {
                    (1, "pull_request_closed")
                } else if branch != t.default_branch {
                    (2, "pull_request_retargeted")
                } else if head != Some(commit) {
                    (3, "pull_request_head_moved")
                } else {
                    (0, "verified")
                };
            if shown.is_none_or(|(prior, _)| rank < prior) {
                out["observed"]["pullRequest"] = json!({"number":number,"url":url,"state":state,"headSha":commit,"baseBranch":branch});
                out["comparison"]["head"] = json!(head.map_or("unknown", |h| verdict(h == commit)));
                out["comparison"]["target"] = json!(verdict(branch == t.default_branch));
                shown = Some((rank, outcome));
            }
        }
        out["observed"]["pullRequests"] = json!(count);
        Ok(shown.map(|(_, outcome)| outcome))
    }
    async fn compare(&self, t: &Target, out: &mut Value) -> Result<&'static str, ReadError> {
        let head = self.branch(&t.branch).await?;
        if let Some(h) = &head {
            out["observed"]["branchSha"] = h["sha"].clone();
            out["observed"]["parents"] = h["parents"].clone();
            out["observed"]["treeSha"] = h["treeSha"].clone();
            out["comparison"]["parent"] = json!(verdict(h["parents"] == json!([t.base])));
        }
        let pr = self
            .pulls(t, head.as_ref().and_then(|v| v["sha"].as_str()), out)
            .await?;
        let Some(head) = head else {
            return Ok("branch_missing");
        };
        let base = self.read(&format!("git/commits/{}", t.base)).await?;
        let root = sha(&base["tree"]["sha"]).ok_or_else(|| malformed("commit"))?;
        let tree = self.read(&format!("git/trees/{root}?recursive=1")).await?;
        let truncated = tree["truncated"]
            .as_bool()
            .ok_or_else(|| malformed("tree listing"))?;
        let entries = tree["tree"]
            .as_array()
            .filter(|_| tree["sha"] == root)
            .ok_or_else(|| malformed("tree listing"))?;
        if entries.iter().any(|e| {
            sha(&e["sha"]).is_none()
                || !e["path"].is_string()
                || !e["mode"].is_string()
                || !matches!(e["type"].as_str(), Some("blob" | "commit" | "tree"))
        }) {
            return Err(malformed("tree listing"));
        }
        if truncated {
            out["detail"] = json!("the provider truncated the base tree listing");
            return Ok("incomplete_response");
        }
        let Some(want) = aicos_workspace::publication_tree::with_changes(root, entries, &t.files)
        else {
            out["detail"] =
                json!("the expected tree could not be derived from the base tree listing");
            return Ok("incomplete_response");
        };
        out["comparison"]["tree"] = json!(verdict(head["treeSha"] == want));
        out["expected"]["treeSha"] = json!(want);
        Ok(if out["comparison"]["parent"] == "mismatch" {
            "branch_other_parent"
        } else if out["comparison"]["tree"] == "mismatch" {
            "branch_other_tree"
        } else {
            pr.unwrap_or("branch_without_pull_request")
        })
    }
}
fn verdict(matched: bool) -> &'static str {
    if matched { "match" } else { "mismatch" }
}
pub(super) async fn inspect(app: &App, t: &Target, token: &str) -> Result<Value, Problem> {
    let mut out = json!({"expected":{"baseSha":t.base,"treeSha":null,"baseBranch":t.default_branch},
        "observed":{"branchSha":null,"treeSha":null,"parents":null,"pullRequest":null,"pullRequests":null},
        "comparison":{"parent":"unknown","tree":"unknown","head":"unknown","target":"unknown"},"detail":null});
    let result = async {
        let reader = Reader {
            client: app.provider_http.as_ref().ok_or(ReadError::Temporary)?,
            base: github::repository_url(&t.owner, &t.name)?,
            token,
        };
        reader.compare(t, &mut out).await
    }
    .await;
    let outcome = match result {
        Ok(outcome) => outcome,
        Err(ReadError::Json) => return Err(Problem::Internal),
        Err(e) => {
            let msg = e.message();
            out["detail"] = json!(connections::redact(
                String::from_utf16_lossy(&msg.encode_utf16().take(300).collect::<Vec<_>>()),
                token
            ));
            if !msg.to_ascii_lowercase().contains("malformed")
                && !msg.to_ascii_lowercase().contains("does not match")
                && matches!(e.status(), 0 | 429 | 401 | 403 | 500..=599)
            {
                "provider_unavailable"
            } else {
                "incomplete_response"
            }
        }
    };
    out["outcome"] = json!(outcome);
    Ok(out)
}
