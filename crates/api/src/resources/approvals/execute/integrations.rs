use super::*;
use crate::resources::{connections, secrets};
use aicos_integrations::{mcp, rest};
use aicos_outbound::policy::Policy;
use serde_json::value::RawValue;

fn clip(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
fn fields(t: &Value, required: &[&str], optional: &[&str]) -> Result<(), Problem> {
    let o = t.as_object().ok_or(Problem::Internal)?;
    if required.iter().any(|k| !o.contains_key(*k))
        || o.keys()
            .any(|k| !required.contains(&k.as_str()) && !optional.contains(&k.as_str()))
    {
        return Err(Problem::Internal);
    }
    Ok(())
}
pub(super) async fn apply(
    app: &App,
    ctx: &mut TenantScope,
    company: &str,
    action: &str,
    t: &Value,
) -> Result<Effect, Problem> {
    let key = uuid(t, "connectionId")?;
    let alias = text(t, "alias")?;
    let (provider, verb) = match action {
        "http.write" => {
            fields(
                t,
                &["connectionId", "alias", "method", "path", "url"],
                &["query", "body"],
            )?;
            ("http", "sent")
        }
        "mcp.call" => {
            fields(t, &["connectionId", "alias", "tool", "arguments"], &[])?;
            ("mcp", "called")
        }
        "data.export" => {
            fields(t, &["connectionId", "alias", "query", "queryDigest"], &[])?;
            let query = text(t, "query")?;
            if query.is_empty()
                || query.encode_utf16().count() > 2000
                || !input::content_digest(text(t, "queryDigest")?)
            {
                return Err(Problem::Internal);
            }
            if aicos_workspace::revision(query.as_bytes()) != text(t, "queryDigest")? {
                return Ok(Effect::failed(
                    "The approved query does not match its digest.",
                ));
            }
            ("postgres", "exported")
        }
        _ => return Err(Problem::Internal),
    };
    let row=sqlx::query("SELECT alias,status,credential_ref,config::text,discovered_tools::text,allow_private_network FROM connections WHERE id=$1::text::uuid AND company_id=$2::text::uuid AND provider=$3")
        .bind(key).bind(company).bind(provider).fetch_optional(&mut *ctx.tx).await?;
    let Some(row) = row else {
        return Ok(Effect::failed("The approved connection no longer exists."));
    };
    if row.try_get::<Option<&str>, _>("alias")? != Some(alias) {
        return Ok(Effect::failed("The approved connection no longer exists."));
    }
    let status: &str = row.try_get("status")?;
    if status != "active" {
        return Ok(Effect::failed(format!(
            "The connection is {status}; nothing was {verb}."
        )));
    }
    let allow = app.loopback_integrations && row.try_get("allow_private_network")?;
    let policy = Policy {
        allow_private: allow,
        allow_loopback: allow,
    };
    let config: Value =
        serde_json::from_str(row.try_get("config")?).map_err(|_| Problem::Internal)?;
    // Resolve and confirm the scoped URL or advertised tool before consulting the vault.
    let rest = if action == "http.write" {
        let path = text(t, "path")?;
        let method = text(t, "method")?;
        if !matches!(method, "POST" | "PUT" | "PATCH" | "DELETE")
            || path.is_empty()
            || path.encode_utf16().count() > 500
        {
            return Err(Problem::Internal);
        }
        let mut query = Vec::new();
        if let Some(q) = t.get("query") {
            for (k, v) in q.as_object().ok_or(Problem::Internal)? {
                query.push((k.clone(), v.as_str().ok_or(Problem::Internal)?.to_owned()))
            }
            query.sort_by_key(|(k, _)| aicos_js_json::stringify::array_index(k));
        }
        let globs: Vec<String> = serde_json::from_value(config["allowedPaths"].clone())
            .map_err(|_| Problem::Internal)?;
        let call =
            match rest::Call::prepare(text(&config, "baseUrl")?, &globs, method, path, &query) {
                Ok(c) => c,
                Err(rest::ScopeError::Path) => {
                    return Ok(Effect::failed(format!(
                        "path {} is not allowed on this connection",
                        clip(
                            &path
                                .chars()
                                .map(|c| if c.is_control() { '?' } else { c })
                                .collect::<String>(),
                            200
                        )
                    )));
                }
                Err(rest::ScopeError::Normalized) => {
                    return Ok(Effect::failed(
                        "the path changes when normalized; it is not allowed on this connection",
                    ));
                }
                Err(_) => return Err(Problem::Internal),
            };
        if call.url() != text(t, "url")? {
            return Ok(Effect::failed(
                "The approved URL no longer matches the connection.",
            ));
        }
        Some(call)
    } else {
        None
    };
    if provider == "mcp" {
        let tool = text(t, "tool")?;
        if tool.is_empty()
            || tool.len() > 64
            || !tool
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            || !t["arguments"].is_object()
        {
            return Err(Problem::Internal);
        }
        let tools: Vec<Value> = serde_json::from_str(row.try_get("discovered_tools")?)
            .map_err(|_| Problem::Internal)?;
        if !tools.iter().any(|v| v["name"] == tool) {
            return Ok(Effect::failed(format!(
                "The MCP server no longer offers {tool}."
            )));
        }
    }
    let secret = match secrets::credential(
        app,
        ctx,
        company,
        row.try_get("credential_ref")?,
        "this service",
    )
    .await
    {
        Ok(v) => v,
        Err(Problem::LifecycleConflict(m)) => return Ok(Effect::failed(m)),
        Err(p) => return Err(p),
    };
    let token = secret.as_ref().map(|s| s.as_str());
    if let Some(call) = rest {
        let body = t
            .get("body")
            .map(|v| aicos_js_json::stringify::ordinary(v).into_bytes());
        let r = match call
            .send(
                &app.outbound,
                policy,
                token,
                body,
                t.get("body").is_some(),
                rest::TIMEOUT_MS,
            )
            .await
        {
            Ok(r) => r,
            Err(e) => {
                return Ok(Effect::failed(connections::failure(
                    aicos_integrations::Failure::Network(e),
                    token.unwrap_or_default(),
                )));
            }
        };
        if !(200..300).contains(&r.status) {
            return Ok(Effect::failed(format!(
                "The service answered HTTP {}.",
                r.status
            )));
        }
        return Ok(Effect::Executed {
            origin: format!("http:{alias}"),
            uri: Some(call.url().into()),
            result: json!({"status":r.status,"responseSha256":r.sha256,"responsePreview":clip(&r.body,1000),"truncated":r.truncated}),
            summary: json!({"method":t["method"],"path":t["path"],"status":r.status,"responseSha256":r.sha256}),
        });
    }
    if provider == "mcp" {
        let tool = text(t, "tool")?;
        let client = mcp::Client::new(
            text(&config, "endpointUrl")?.into(),
            token.map(str::to_owned),
            policy,
            None,
        );
        let result = async {
            client.connect(&app.outbound).await?;
            client
                .call(
                    &app.outbound,
                    tool,
                    &aicos_js_json::stringify::ordinary(&t["arguments"]),
                )
                .await
        }
        .await;
        let raw = match result {
            Ok(raw) => raw,
            Err(e) => {
                let m = match e {
                    mcp::Error::Protocol(m) | mcp::Error::Network(m) | mcp::Error::Transient(m) => {
                        m
                    }
                    mcp::Error::Rpc(chars) => String::from_utf16_lossy(&chars),
                    mcp::Error::InvalidTool => return Err(Problem::Internal),
                };
                return Ok(Effect::failed(connections::redact(
                    m,
                    token.unwrap_or_default(),
                )));
            }
        };
        let reply: Value = serde_json::from_str(&raw).map_err(|_| Problem::Internal)?;
        let content = aicos_js_json::stringify::ordinary(&reply["content"]);
        if reply["isError"] == true {
            return Ok(Effect::failed(format!(
                "The tool reported an error: {}",
                clip(&content, 500)
            )));
        }
        return Ok(Effect::recorded(
            format!("mcp:{alias}:{tool}"),
            None,
            json!({"tool":tool,"resultSha256":aicos_workspace::revision(content.as_bytes()),"resultPreview":clip(&content,1000)}),
        ));
    }
    let Some(token) = token.filter(|s| !s.is_empty()) else {
        return Ok(Effect::failed("The connection has no credential."));
    };
    let query = text(t, "query")?;
    let result = match app
        .external_db
        .query(token, policy, query, 1000, 5 * 1024 * 1024)
        .await
    {
        Ok(r) => r,
        Err(e) => return Ok(Effect::failed(connections::failure(e, token))),
    };
    let bytes = csv_bytes(&result)?;
    if bytes.len() > 5_242_880 {
        return Ok(Effect::failed("The export is larger than 5 MB."));
    }
    let digest = aicos_workspace::revision(&bytes);
    let artifact:String=sqlx::query_scalar("INSERT INTO artifacts(tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes) VALUES($1::text::uuid,$2::text::uuid,'data_export','text/csv; charset=utf-8',$3,$4,$5) RETURNING id::text")
        .bind(&ctx.tenant).bind(company).bind(&digest).bind(bytes.len() as i32).bind(bytes).fetch_one(&mut *ctx.tx).await?;
    let summary = json!({"artifactId":artifact,"sha256":digest,"rows":result.rows.len(),"truncated":result.truncated});
    let mut data = summary.clone();
    data["columns"] = json!(result.columns);
    data["queryDigest"] = t["queryDigest"].clone();
    Ok(Effect::Executed {
        origin: format!("postgres:{alias}"),
        uri: Some(format!("/v1/artifacts/{artifact}")),
        summary,
        result: data,
    })
}
fn csv_bytes(data: &aicos_integrations::Rows) -> Result<Vec<u8>, Problem> {
    #[derive(serde::Deserialize)]
    struct Page<'a> {
        #[serde(borrow)]
        rows: Vec<Vec<&'a RawValue>>,
    }
    let doc =
        aicos_integrations::data::query_document(data, 1000).map_err(|_| Problem::Internal)?;
    let page: Page = serde_json::from_slice(&doc).map_err(|_| Problem::Internal)?;
    let mut cells = vec![
        data.columns
            .iter()
            .map(|s| s.encode_utf16().collect::<Vec<_>>())
            .collect(),
    ];
    for row in page.rows {
        cells.push(
            row.into_iter()
                .map(|v| match v.get() {
                    "null" => vec![],
                    s if s.starts_with('"') => aicos_js_json::units(s),
                    s => s.encode_utf16().collect(),
                })
                .collect(),
        );
    }
    Ok(String::from_utf16_lossy(&aicos_integrations::data::csv(&cells)).into_bytes())
}
