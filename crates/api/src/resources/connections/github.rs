//! GitHub's fixed identity endpoint. Credentials may only follow same-origin redirects.
use reqwest::{Client, StatusCode, Url, header};
use serde_json::Value;
use std::time::Duration;

pub(super) enum Failure {
    Temporary,
    Rejected(String),
}

pub(super) async fn identity(client: &Client, token: &str) -> Result<Option<String>, Failure> {
    let url = Url::parse("https://api.github.com/user").expect("fixed GitHub URL");
    tokio::time::timeout(Duration::from_secs(15), fetch_login(client, url, token))
        .await
        .map_err(|_| Failure::Temporary)?
}

async fn fetch_login(client: &Client, url: Url, token: &str) -> Result<Option<String>, Failure> {
    let reply = get(client, url, token)
        .await
        .map_err(|_| Failure::Temporary)?;
    let status = reply.status();
    if status.is_server_error() {
        return Err(Failure::Temporary);
    }
    if !status.is_success() {
        return Err(Failure::Rejected(format!(
            "GitHub returned {}",
            status.as_u16()
        )));
    }
    let bytes = reply
        .bytes()
        .await
        .map_err(|_| Failure::Rejected("terminated".into()))?;
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    if bytes.is_empty() {
        return Err(Failure::Rejected("Unexpected end of JSON input".into()));
    }
    let data: Value = serde_json::from_slice(bytes)
        .map_err(|_| Failure::Rejected("GitHub returned invalid JSON".into()))?;
    if data.is_null() {
        return Err(Failure::Rejected(
            "Cannot read properties of null (reading 'login')".into(),
        ));
    }
    Ok(data.get("login").and_then(Value::as_str).map(str::to_owned))
}
/// Follow the same redirect and credential rules for every GitHub read.
pub(in crate::resources) async fn get(
    client: &Client,
    url: Url,
    token: &str,
) -> Result<reqwest::Response, ()> {
    send(client, url, token, reqwest::Method::GET, None).await
}
pub(in crate::resources) async fn send(
    client: &Client,
    mut url: Url,
    token: &str,
    mut method: reqwest::Method,
    mut body: Option<&Value>,
) -> Result<reqwest::Response, ()> {
    let mut authorized = true;
    for hop in 0..=20 {
        let mut request = client
            .request(method.clone(), url.clone())
            .header(header::USER_AGENT, "aicos-integration-hub")
            .header(header::ACCEPT, "application/vnd.github+json")
            .header("x-github-api-version", "2022-11-28");
        if authorized {
            request = request.bearer_auth(token);
        }
        if let Some(data) = body {
            request = request
                .header(header::CONTENT_TYPE, "application/json")
                .body(aicos_js_json::stringify::ordinary(data));
        }
        let reply = request.send().await.map_err(|_| ())?;
        let status = reply.status();
        if matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) && let Some(location) = reply.headers().get(header::LOCATION)
        {
            let next = location
                .to_str()
                .ok()
                .and_then(|s| url.join(s).ok())
                .ok_or(())?;
            if hop == 20 || !aicos_outbound::fetch_url_allowed(&next) {
                return Err(());
            }
            authorized &= url.origin() == next.origin();
            if (status == StatusCode::SEE_OTHER && method != reqwest::Method::HEAD)
                || (matches!(status, StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND)
                    && method == reqwest::Method::POST)
            {
                method = reqwest::Method::GET;
                body = None;
            }
            url = next;
            continue;
        }
        return Ok(reply);
    }
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router,
        http::HeaderMap,
        response::{IntoResponse, Redirect},
        routing::get,
    };
    use tokio::{net::TcpListener, task::JoinHandle};

    async fn serve(router: Router) -> (Url, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (url, server)
    }

    #[tokio::test]
    async fn identity_headers_failures_and_redirects() {
        let anonymous = get(|h: HeaderMap| async move {
            assert!(!h.contains_key(header::AUTHORIZATION));
            r#"{"login":"redirected"}"#
        });
        let (foreign, other) = serve(Router::new().route("/", anonymous)).await;
        let router = Router::new()
            .route(
                "/user",
                get(|h: HeaderMap| async move {
                    assert_eq!(h[header::AUTHORIZATION], "Bearer fixture");
                    assert_eq!(h[header::USER_AGENT], "aicos-integration-hub");
                    assert_eq!(h[header::ACCEPT], "application/vnd.github+json");
                    assert_eq!(h["x-github-api-version"], "2022-11-28");
                    r#"{"login":"fixture-user"}"#
                }),
            )
            .route("/local", get(|| async { Redirect::temporary("/user") }))
            .route(
                "/remote",
                get(move || async move { Redirect::temporary(foreign.as_str()).into_response() }),
            )
            .route("/denied", get(|| async { StatusCode::FORBIDDEN }))
            .route("/busy", get(|| async { StatusCode::SERVICE_UNAVAILABLE }))
            .route("/loop", get(|| async { Redirect::temporary("/loop") }));
        let (base, server) = serve(router).await;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        for (path, expected) in [
            ("user", "fixture-user"),
            ("local", "fixture-user"),
            ("remote", "redirected"),
        ] {
            let result = fetch_login(&client, base.join(path).unwrap(), "fixture").await;
            assert!(matches!(result,Ok(Some(ref login)) if login==expected));
        }
        assert!(
            matches!(fetch_login(&client,base.join("denied").unwrap(),"fixture").await,Err(Failure::Rejected(m)) if m=="GitHub returned 403")
        );
        for path in ["busy", "loop"] {
            assert!(matches!(
                fetch_login(&client, base.join(path).unwrap(), "fixture").await,
                Err(Failure::Temporary)
            ));
        }
        server.abort();
        other.abort();
    }
}
