use super::{COMPARE_LIMIT, CommitRange, CompareFailure, Info, Problem, valid_sha};
use crate::resources::connections;
use regex::Regex;
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use std::{sync::LazyLock, time::Duration};

static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$").unwrap());
fn unavailable() -> Problem {
    Problem::NotReadyDetail("GitHub is unavailable right now. Try again shortly.".into())
}

pub(in crate::resources) enum ReadError {
    Temporary,
    Timeout,
    Http(StatusCode, String, bool),
    Json,
}
pub(in crate::resources) fn provider_problem(e: ReadError, token: &str) -> Problem {
    if e.transient() {
        Problem::NotReadyDetail("GitHub is unavailable right now. Try again shortly.".into())
    } else if matches!(e, ReadError::Json) {
        Problem::Internal
    } else {
        Problem::LifecycleConflict(connections::redact(
            format!("GitHub refused the request: {}", e.message()),
            token,
        ))
    }
}

impl ReadError {
    pub(in crate::resources) fn status(&self) -> u16 {
        match self {
            Self::Http(s, _, _) => s.as_u16(),
            _ => 0,
        }
    }
    pub(in crate::resources) fn message(&self) -> &str {
        match self {
            Self::Http(_, m, _) => m,
            Self::Temporary => "GitHub unreachable (TypeError)",
            Self::Timeout => "GitHub unreachable (TimeoutError)",
            Self::Json => "GitHub returned invalid JSON",
        }
    }
    pub(in crate::resources) fn transient(&self) -> bool {
        matches!(
            self,
            Self::Temporary | Self::Timeout | Self::Http(_, _, true)
        )
    }
}
pub(in crate::resources) fn repository_url(owner: &str, name: &str) -> Result<Url, ReadError> {
    for (kind, value) in [("owner", owner), ("repository", name)] {
        if !NAME.is_match(value) || value.contains("..") {
            return Err(ReadError::Http(
                StatusCode::BAD_REQUEST,
                format!("invalid {kind}"),
                false,
            ));
        }
    }
    Url::parse(&format!("https://api.github.com/repos/{owner}/{name}/"))
        .map_err(|_| ReadError::Json)
}
pub(in crate::resources) async fn request(
    client: &Client,
    url: Url,
    token: &str,
) -> Result<Value, ReadError> {
    request_page(client, url, token)
        .await
        .map(|(value, _)| value)
}

pub(in crate::resources) async fn request_page(
    client: &Client,
    url: Url,
    token: &str,
) -> Result<(Value, Option<String>), ReadError> {
    send_page(client, url, token, reqwest::Method::GET, None).await
}
pub(in crate::resources) async fn send_page(
    client: &Client,
    url: Url,
    token: &str,
    method: reqwest::Method,
    body: Option<&Value>,
) -> Result<(Value, Option<String>), ReadError> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let reply = connections::github::send(client, url, token, method, body)
            .await
            .map_err(|_| ReadError::Temporary)?;
        let status = reply.status();
        let rate_limited = status == StatusCode::FORBIDDEN
            && reply
                .headers()
                .get("x-ratelimit-remaining")
                .is_some_and(|h| h == "0");
        let link = reply
            .headers()
            .get_all(reqwest::header::LINK)
            .iter()
            .map(|header| String::from_utf8_lossy(header.as_bytes()))
            .collect::<Vec<_>>()
            .join(",");
        let bytes = reply.bytes().await.map_err(|_| ReadError::Temporary)?;
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let json = serde_json::from_slice::<Value>(bytes);
        if !status.is_success() {
            let mut msg = format!("GitHub returned {}", status.as_u16());
            if let Some(message) = json
                .ok()
                .and_then(|o| o["message"].as_str().map(str::to_owned))
            {
                msg.push_str(": ");
                msg.push_str(&String::from_utf16_lossy(
                    &message.encode_utf16().take(200).collect::<Vec<_>>(),
                ));
            }
            return Err(ReadError::Http(
                status,
                msg,
                rate_limited || status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS,
            ));
        }
        json.map(|value| (value, (!link.is_empty()).then_some(link)))
            .map_err(|_| ReadError::Json)
    })
    .await
    .map_err(|_| ReadError::Timeout)?
}
async fn read(client: &Client, url: Url, token: &str) -> Result<Option<Value>, Problem> {
    match request(client, url, token).await {
        Ok(v) => Ok(Some(v)),
        Err(ReadError::Http(StatusCode::NOT_FOUND | StatusCode::FORBIDDEN, _, _)) => Ok(None),
        Err(ReadError::Http(_, _, true)) => Err(unavailable()),
        Err(ReadError::Http(_, msg, _)) => Err(Problem::LifecycleConflict(connections::redact(
            format!("GitHub refused the request: {msg}"),
            token,
        ))),
        Err(ReadError::Temporary | ReadError::Timeout) => Err(unavailable()),
        Err(ReadError::Json) => Err(Problem::Internal),
    }
}

async fn page(
    client: &Client,
    mut url: Url,
    number: usize,
    token: &str,
) -> Result<Value, CompareFailure> {
    url.query_pairs_mut()
        .append_pair("per_page", "100")
        .append_pair("page", &number.to_string());
    request(client, url, token).await.map_err(|e| match e {
        ReadError::Http(StatusCode::NOT_FOUND, _, _) => CompareFailure::MissingRevision,
        ReadError::Http(_, msg, false) => CompareFailure::Refused(msg),
        _ => CompareFailure::Unavailable,
    })
}

fn commits(page: &Value) -> impl Iterator<Item = String> + '_ {
    page["commits"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["sha"].as_str())
        .filter(|s| valid_sha(s))
        .map(String::from)
}

pub(in crate::resources) async fn compare(
    client: Option<&Client>,
    owner: &str,
    name: &str,
    token: &str,
    base: &str,
    head: &str,
) -> Result<CommitRange, CompareFailure> {
    let repo =
        repository_url(owner, name).map_err(|e| CompareFailure::Refused(e.message().into()))?;
    if !valid_sha(base) || !valid_sha(head) {
        return Err(CompareFailure::Refused("invalid sha".into()));
    }
    let client = client.ok_or(CompareFailure::Unavailable)?;
    let url = repo
        .join(&format!("compare/{base}...{head}"))
        .map_err(|_| CompareFailure::Unavailable)?;
    let first = page(client, url.clone(), 1, token).await?;
    let status = first["status"]
        .as_str()
        .filter(|s| matches!(*s, "ahead" | "behind" | "identical" | "diverged"))
        .ok_or(CompareFailure::Unavailable)?;
    let count = |key: &str| {
        first[key]
            .as_f64()
            .filter(|v| v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(v))
            .map(|v| v as u64)
            .ok_or(CompareFailure::Unavailable)
    };
    let (ahead, behind, total) = (
        count("ahead_by")?,
        count("behind_by")?,
        count("total_commits")?,
    );
    let merge_base = first["merge_base_commit"]["sha"]
        .as_str()
        .filter(|s| valid_sha(s))
        .map(String::from);
    let mut listed: Vec<_> = commits(&first).collect();
    let mut last = listed.len();
    let mut number = 2;
    while last == 100 && (listed.len() as u64) < total.min(COMPARE_LIMIT as u64) {
        let start = listed.len();
        listed.extend(commits(&page(client, url.clone(), number, token).await?));
        last = listed.len() - start;
        number += 1;
    }
    listed.truncate(COMPARE_LIMIT);
    Ok(CommitRange {
        status: status.into(),
        ahead,
        behind,
        merge_base,
        truncated: (listed.len() as u64) < total,
        commits: listed,
    })
}

async fn at(
    client: &Client,
    mut url: Url,
    owner: &str,
    name: &str,
    token: &str,
) -> Result<Option<Info>, Problem> {
    for (field, value) in [("owner", owner), ("repository", name)] {
        if !NAME.is_match(value) {
            return Err(Problem::LifecycleConflict(format!(
                "GitHub refused the request: invalid {field}"
            )));
        }
    }
    url.path_segments_mut()
        .map_err(|_| Problem::Internal)?
        .extend(["repos", owner, name]);
    let Some(repo) = read(client, url.clone(), token).await? else {
        return Ok(None);
    };
    let branch = repo["default_branch"].as_str().ok_or(Problem::Internal)?;
    url.path_segments_mut()
        .map_err(|_| Problem::Internal)?
        .extend(["git", "ref", "heads", branch]);
    let Some(head) = read(client, url, token).await? else {
        return Ok(None);
    };
    let id = repo["id"].as_u64().ok_or(Problem::Internal)?;
    let head = head["object"]["sha"]
        .as_str()
        .ok_or(Problem::Internal)?
        .to_owned();
    Ok(Some(Info {
        provider_id: id.to_string(),
        branch: branch.into(),
        visibility: if repo["private"] == true {
            "private"
        } else {
            "public"
        },
        head,
    }))
}
pub(super) async fn observe(
    client: Option<&Client>,
    owner: &str,
    name: &str,
    token: &str,
) -> Result<Option<Info>, Problem> {
    at(
        client.ok_or_else(unavailable)?,
        Url::parse("https://api.github.com").expect("fixed GitHub URL"),
        owner,
        name,
        token,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        http::{HeaderMap, header},
        routing::get,
    };
    use serde_json::json;
    #[tokio::test]
    async fn reads_metadata_and_the_encoded_default_branch() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let router = Router::new()
            .route(
                "/repos/org/app",
                get(|h: HeaderMap| async move {
                    assert_eq!(h[header::AUTHORIZATION], "Bearer fixture");
                    Json(json!({"id":87,"private":true,"default_branch":"release/main"}))
                }),
            )
            .route(
                "/repos/org/app/git/ref/heads/{branch}",
                get(
                    |axum::extract::Path(branch): axum::extract::Path<String>| async move {
                        assert_eq!(branch, "release/main");
                        Json(json!({"object":{"sha":"a".repeat(40)}}))
                    },
                ),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let result = at(&client, base.clone(), "org", "app", "fixture")
            .await
            .ok()
            .flatten()
            .unwrap();
        assert_eq!(
            (
                result.provider_id.as_str(),
                result.branch.as_str(),
                result.visibility
            ),
            ("87", "release/main", "private")
        );
        assert_eq!(result.head, "a".repeat(40));
        assert!(matches!(
            at(&client, base, "org", "missing", "fixture").await,
            Ok(None)
        ));
        server.abort();
    }
}
