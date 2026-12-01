use crate::{JobError, Mutations, resolve_env};
use reqwest::{Client, Method, StatusCode, Url};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub struct Repository<'a> {
    pub http: &'a Client,
    pub owner: &'a str,
    pub name: &'a str,
    pub token: String,
    pub cancel: &'a CancellationToken,
    pub mutations: &'a Mutations,
}
impl<'a> Repository<'a> {
    pub fn private(
        http: &'a Client,
        repo: &'a Value,
        tenant: &str,
        cancel: &'a CancellationToken,
        mutations: &'a Mutations,
    ) -> Result<Self, JobError> {
        let mut token = resolve_env(repo["credentialRef"].as_str().unwrap_or_default(), tenant);
        if let Err(e) = &mut token {
            e.message.push_str(
                " (the private worker resolves repository credentials from its own environment)",
            );
        }
        Self::new(
            http,
            repo["owner"].as_str().unwrap_or_default(),
            repo["name"].as_str().unwrap_or_default(),
            token?,
            cancel,
            mutations,
        )
    }
    pub fn new(
        http: &'a Client,
        owner: &'a str,
        name: &'a str,
        token: String,
        cancel: &'a CancellationToken,
        mutations: &'a Mutations,
    ) -> Result<Self, JobError> {
        for v in [owner, name] {
            if v.is_empty()
                || v.len() > 100
                || v.contains("..")
                || !v.as_bytes()[0].is_ascii_alphanumeric()
                || !v
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
            {
                return Err(JobError::invalid("invalid repository coordinates"));
            }
        }
        Ok(Self {
            http,
            owner,
            name,
            token,
            cancel,
            mutations,
        })
    }
    pub async fn request(
        &self,
        method: Method,
        suffix: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response, JobError> {
        let url = Url::parse(&format!(
            "https://api.github.com/repos/{}/{}{}{}",
            self.owner,
            self.name,
            if suffix.is_empty() { "" } else { "/" },
            suffix.trim_start_matches('/')
        ))
        .map_err(|_| JobError::invalid("invalid GitHub path"))?;
        let mut request = self
            .http
            .request(method, url)
            .bearer_auth(&self.token)
            .header("user-agent", "aicos-integration-hub")
            .header("x-github-api-version", "2022-11-28")
            .header("accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(30));
        if let Some(v) = body {
            request = request.json(v);
        }
        tokio::select! {biased;_=self.cancel.cancelled()=>Err(JobError::new("PoolJobFailed","the lease ended")),
        r=request.send()=>r.map_err(|_|JobError::provider("GitHub unreachable (TypeError)",true))}
    }
    async fn bytes(&self, res: reqwest::Response) -> Result<Vec<u8>, JobError> {
        let status = res.status();
        let limited = res
            .headers()
            .get("x-ratelimit-remaining")
            .is_some_and(|s| s == "0");
        // ADR-0204: a download (an archive in particular) is never buffered past the
        // compressed-archive ceiling, whatever Content-Length claims.
        let max = aicos_workspace::archive::Limits::default().compressed_bytes;
        let read = async {
            let mut res = res;
            let mut out = Vec::new();
            while let Some(chunk) = res.chunk().await? {
                if (out.len() + chunk.len()) as u64 > max {
                    return Ok(None);
                }
                out.extend_from_slice(&chunk);
            }
            Ok::<_, reqwest::Error>(Some(out))
        };
        let bytes = tokio::select! {biased;_=self.cancel.cancelled()=>return Err(JobError::new("PoolJobFailed","the lease ended")),
        r=read=>r.map_err(|_|JobError::provider("GitHub unreachable (TypeError)",true))?};
        let Some(bytes) = bytes else {
            return Err(JobError::new(
                "RepositoryNotReady",
                format!("the repository archive is larger than {max} bytes (archive_too_large)"),
            ));
        };
        if !status.is_success() {
            let detail = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| {
                v["message"]
                    .as_str()
                    .map(|s| s.chars().take(200).collect::<String>())
            });
            let mut msg = format!("GitHub returned {}", status.as_u16());
            if let Some(s) = detail {
                msg.push_str(": ");
                msg.push_str(&s);
            }
            if self.token.len() >= 8 {
                msg = msg.replace(&self.token, "[REDACTED]");
            }
            return Err(JobError::provider(
                msg,
                status.is_server_error()
                    || status.as_u16() == 429
                    || status == StatusCode::FORBIDDEN && limited,
            ));
        }
        Ok(bytes)
    }
    pub async fn json(
        &self,
        method: Method,
        suffix: &str,
        body: Option<&Value>,
    ) -> Result<Value, JobError> {
        self.decode(self.request(method, suffix, body).await?).await
    }
    pub async fn decode(&self, response: reqwest::Response) -> Result<Value, JobError> {
        let bytes = self.bytes(response).await?;
        serde_json::from_slice(&bytes)
            .map_err(|_| JobError::provider("GitHub returned invalid JSON", true))
    }
    pub async fn get(&self, suffix: &str) -> Result<Value, JobError> {
        self.json(Method::GET, suffix, None).await
    }
    pub async fn archive(&self, sha: &str) -> Result<Vec<u8>, JobError> {
        if !valid_sha(sha) {
            return Err(JobError::invalid("invalid Git commit"));
        }
        let mut res = self
            .request(Method::GET, &format!("tarball/{sha}"), None)
            .await?;
        // GitHub serves private archives through time-limited codeload URLs. The bearer token
        // belongs to the API origin only, never to an archive redirect.
        for _ in 0..5 {
            if !res.status().is_redirection() {
                return self.bytes(res).await;
            }
            let loc = res
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| res.url().join(v).ok())
                .ok_or_else(|| JobError::provider("invalid archive redirect", false))?;
            if loc.scheme() != "https"
                || loc.username() != ""
                || loc.password().is_some()
                || loc.port_or_known_default() != Some(443)
                || !matches!(
                    loc.host_str(),
                    Some("api.github.com" | "codeload.github.com")
                )
            {
                return Err(JobError::provider("invalid archive redirect", false));
            }
            let mut req = self
                .http
                .get(loc.clone())
                .header("user-agent", "aicos-integration-hub")
                .timeout(Duration::from_secs(30));
            if loc.host_str() == Some("api.github.com") {
                req = req.bearer_auth(&self.token);
            }
            res = tokio::select! {biased;_=self.cancel.cancelled()=>return Err(JobError::new("PoolJobFailed","the lease ended")),v=req.send()=>v.map_err(|_|JobError::provider("GitHub unreachable (TypeError)",true))?};
        }
        Err(JobError::provider("too many archive redirects", true))
    }
    pub async fn info(&self) -> Result<(String, String), JobError> {
        let repo = self.get("").await?;
        let branch = repo["default_branch"]
            .as_str()
            .ok_or_else(|| JobError::provider("malformed repository", true))?;
        let head = self
            .get(&format!(
                "git/ref/heads/{}",
                branch.split('/').map(encode).collect::<Vec<_>>().join("/")
            ))
            .await?;
        Ok((branch.into(), sha(&head["object"]["sha"])?))
    }
    pub async fn pull(&self, n: u64) -> Result<Value, JobError> {
        self.get(&format!("pulls/{n}")).await
    }
    pub async fn create_tree(&self, base: &str, changes: &[Value]) -> Result<String, JobError> {
        let commit = self.get(&format!("git/commits/{base}")).await?;
        let base_tree = sha(&commit["tree"]["sha"])?;
        let tree: Vec<_> = changes
            .iter()
            .map(|f| {
                let mut entry = json!({"path":f["path"],"mode":"100644","type":"blob"});
                if f["content"].is_null() {
                    entry["sha"] = Value::Null;
                } else {
                    entry["content"] = f["content"].clone();
                }
                entry
            })
            .collect();
        sha(&self
            .json(
                Method::POST,
                "git/trees",
                Some(&json!({"base_tree":base_tree,"tree":tree})),
            )
            .await?["sha"])
    }
}
pub fn valid_sha(v: &str) -> bool {
    v.len() == 40
        && v.bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}
pub fn sha(v: &Value) -> Result<String, JobError> {
    v.as_str()
        .filter(|s| valid_sha(s))
        .map(str::to_owned)
        .ok_or_else(|| JobError::provider("malformed Git object identifier", true))
}
pub fn encode(s: &str) -> String {
    let mut u = Url::parse("https://api.github.com/").unwrap();
    u.path_segments_mut().unwrap().push(s);
    u.path()[1..].to_owned()
}
