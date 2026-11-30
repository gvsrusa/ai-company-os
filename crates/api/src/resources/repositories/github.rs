use super::{Info, Problem};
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

async fn read(client: &Client, url: Url, token: &str) -> Result<Option<Value>, Problem> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let reply = connections::github::get(client, url, token)
            .await
            .map_err(|_| unavailable())?;
        let status = reply.status();
        if matches!(status, StatusCode::NOT_FOUND | StatusCode::FORBIDDEN) {
            return Ok(None);
        }
        if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
            return Err(unavailable());
        }
        let bytes = reply.bytes().await.map_err(|_| unavailable())?;
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let json = serde_json::from_slice::<Value>(bytes);
        if !status.is_success() {
            let mut msg = format!(
                "GitHub refused the request: GitHub returned {}",
                status.as_u16()
            );
            if let Some(message) = json
                .ok()
                .and_then(|o| o["message"].as_str().map(str::to_owned))
            {
                msg.push_str(": ");
                msg.push_str(&String::from_utf16_lossy(
                    &message.encode_utf16().take(200).collect::<Vec<_>>(),
                ));
            }
            return Err(Problem::LifecycleConflict(connections::redact(msg, token)));
        }
        Ok(Some(json.map_err(|_| Problem::Internal)?))
    })
    .await
    .map_err(|_| unavailable())?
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
