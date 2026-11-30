//! Scoped REST requests and credential probes over the guarded HTTP transport.
use aicos_outbound::{Failure, Request, Transport, policy::Policy};
use ring::digest;
use url::{Position, Url};

pub const TIMEOUT_MS: u64 = 10_000;
pub const RESPONSE_CAP: usize = 256 * 1024;

#[derive(Debug, PartialEq)]
pub enum ScopeError {
    Method,
    Path,
    Base,
    Normalized,
}

fn path_allowed(path: &str, globs: &[String]) -> bool {
    if !path.starts_with('/') || path.len() > 500 || path.contains("//") {
        return false;
    }
    let bytes = path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            let Some(pair) = path.get(i + 1..i + 3) else {
                return false;
            };
            if !pair.bytes().all(|b| b.is_ascii_hexdigit()) {
                return false;
            }
            let Ok(decoded) = u8::from_str_radix(pair, 16) else {
                return false;
            };
            if matches!(decoded, 0..=31 | 127..=255 | b'.' | b'/' | b'\\' | b';' | b'%') {
                return false;
            }
            i += 3;
        } else if b.is_ascii_alphanumeric() || b"._~!$&'()+,=:@/-".contains(&b) {
            i += 1;
        } else {
            return false;
        }
    }
    let segments: Vec<_> = path[1..].split('/').collect();
    if segments.iter().any(|s| matches!(*s, "." | "..")) {
        return false;
    }
    globs.iter().any(|glob| {
        let mut actual = segments.iter();
        let mut expected = glob.split('/').skip(1).peekable();
        while let Some(segment) = expected.next() {
            if segment == "**" && expected.peek().is_none() {
                return true;
            }
            match actual.next() {
                Some(&s) if (segment == "*" && !s.is_empty()) || segment == s => (),
                _ => return false,
            }
        }
        actual.next().is_none()
    })
}

pub struct Call {
    method: String,
    url: Url,
}
impl Call {
    pub fn prepare(
        base: &str,
        globs: &[String],
        method: &str,
        path: &str,
        query: &[(String, String)],
    ) -> Result<Self, ScopeError> {
        if !matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
            return Err(ScopeError::Method);
        }
        if !path_allowed(path, globs) {
            return Err(ScopeError::Path);
        }
        let base = Url::parse(base).map_err(|_| ScopeError::Base)?;
        let prefix = base.path().trim_end_matches('/');
        let mut url =
            Url::parse(&base.origin().ascii_serialization()).map_err(|_| ScopeError::Base)?;
        url.set_path(&format!("{prefix}{path}"));
        if url.path().strip_prefix(prefix) != Some(path) {
            return Err(ScopeError::Normalized);
        }
        if !query.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(query.iter().map(|(k, v)| (k, v)));
        }
        Ok(Self {
            method: method.to_owned(),
            url,
        })
    }

    pub fn url(&self) -> &str {
        self.url.as_str()
    }

    pub async fn send(
        &self,
        transport: &Transport,
        policy: Policy,
        token: Option<&str>,
        json: Option<Vec<u8>>,
        has_json: bool,
        timeout: u64,
    ) -> Result<Reply, Failure> {
        let mut headers = authorization(token);
        headers.push((
            "accept".into(),
            "application/json, text/plain;q=0.9, */*;q=0.1".into(),
        ));
        headers.push(("user-agent".into(), "aicos-integrations".into()));
        let send_body = self.method != "GET" && has_json;
        if send_body {
            headers.push(("content-type".into(), "application/json".into()));
        }
        let res = transport
            .send(Request {
                url: self.url.to_string(),
                method: self.method.clone(),
                headers,
                body: if send_body { json } else { None },
                policy,
                timeout_ms: timeout,
                max_bytes: RESPONSE_CAP,
                truncate: true,
                resolved: None,
            })
            .await?;
        Ok(Reply {
            status: res.status,
            content_type: res.headers.get("content-type").cloned(),
            sha256: format!(
                "sha256:{}",
                hex::encode(digest::digest(&digest::SHA256, &res.body))
            ),
            body: String::from_utf8_lossy(&res.body).into_owned(),
            truncated: res.truncated,
        })
    }
}

fn authorization(token: Option<&str>) -> Vec<(String, String)> {
    token
        .filter(|s| !s.is_empty())
        .map(|s| vec![("authorization".into(), format!("Bearer {s}"))])
        .unwrap_or_default()
}

pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: String,
    pub sha256: String,
    pub truncated: bool,
}
pub enum ProbeError {
    InvalidUrl,
    Network(Failure),
    Credential(u16),
}
pub async fn probe(
    transport: &Transport,
    base: &str,
    policy: Policy,
    token: Option<&str>,
) -> Result<(String, u16), ProbeError> {
    let url = Url::parse(base).map_err(|_| ProbeError::InvalidUrl)?;
    let host = url[Position::BeforeHost..Position::AfterPort].to_owned();
    let res = transport
        .send(Request {
            url: url.to_string(),
            method: "GET".into(),
            headers: authorization(token),
            body: None,
            policy,
            timeout_ms: TIMEOUT_MS,
            max_bytes: 1024,
            truncate: true,
            resolved: None,
        })
        .await
        .map_err(ProbeError::Network)?;
    if matches!(res.status, 401 | 403) {
        return Err(ProbeError::Credential(res.status));
    }
    Ok((host, res.status))
}
