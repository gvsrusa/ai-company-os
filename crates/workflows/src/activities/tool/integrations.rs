use super::super::{RunActivities, Tx, credentials, spend::clipped, workspace::s};
use super::{Output, ToolError, ToolResult, approval};
use aicos_api_core::envelope::WorkEnvelope;
use aicos_integrations::{mcp, rest};
use aicos_outbound::policy::Policy;
use serde_json::{Value, json};

fn safe_error(message: &str, credential: Option<&str>) -> ToolError {
    let cleaned = credential
        .filter(|s| s.encode_utf16().count() >= 8)
        .map(|s| message.replace(s, "[REDACTED]"));
    ToolError::input(clipped(cleaned.as_deref().unwrap_or(message), 300))
}

struct Connection<'a> {
    host: &'a RunActivities,
    scope: &'a WorkEnvelope,
    run: &'a Value,
    data: &'a Value,
    policy: Policy,
    seq: i32,
}

impl Connection<'_> {
    async fn credential(&self, tx: &mut Tx) -> ToolResult<Option<String>> {
        let Some(reference) = self.data["credential_ref"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        credentials::resolve(
            self.host,
            tx,
            self.scope,
            s(self.run, "company_id"),
            reference,
        )
        .await?
        .map(Some)
        .map_err(|e| ToolError::input(format!("the connection credential is not available: {e}")))
    }

    async fn http(&self, tx: &mut Tx, args: &Value) -> ToolResult<Output> {
        let method = s(args, "method").to_uppercase();
        if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
            return Err(ToolError::input(
                "method must be one of GET, POST, PUT, PATCH, DELETE",
            ));
        }
        let path = s(args, "path");
        let mut query = vec![];
        if let Some(raw) = args.get("query") {
            let invalid = || ToolError::input("query must be an object of string values");
            for (k, v) in raw.as_object().ok_or_else(invalid)? {
                query.push((k.clone(), v.as_str().ok_or_else(invalid)?.to_owned()));
            }
            query.sort_by_key(|(k, _)| aicos_js_json::stringify::array_index(k));
        }
        let config = &self.data["config"];
        let paths = serde_json::from_value::<Vec<String>>(config["allowedPaths"].clone())
            .map_err(|_| ToolError::input("the connection's path scope is unavailable"))?;
        let call = rest::Call::prepare(s(config, "baseUrl"), &paths, &method, path, &query)
            .map_err(|error| match error {
                rest::ScopeError::Path => {
                    let path = path
                        .chars()
                        .map(|c| if c.is_control() { '?' } else { c })
                        .collect::<String>();
                    safe_error(
                        &format!(
                            "path {} is not allowed on this connection",
                            clipped(&path, 200)
                        ),
                        None,
                    )
                }
                rest::ScopeError::Normalized => ToolError::input(
                    "the path changes when normalized; it is not allowed on this connection",
                ),
                _ => ToolError::input("the connection URL is invalid"),
            })?;
        if method != "GET" {
            let reason = s(args, "reason").trim();
            if !(1..=2_000).contains(&reason.encode_utf16().count()) {
                return Err(ToolError::input(
                    "reason must be 1-2000 characters for a write",
                ));
            }
            let mut target = json!({
                "connectionId":self.data["id"],"alias":self.data["alias"],"method":method,
                "path":path,"url":call.url()
            });
            for field in ["query", "body"] {
                if let Some(v) = args.get(field) {
                    target[field] = v.clone();
                }
            }
            return self.request(
                tx, "http.write", &target, reason, json!({"request":{"method":method,"path":path}}),
                "Nothing was sent. People decide and execute this request; continue with your task.",
            ).await;
        }
        if let Some(broker) = &self.host.broker {
            return self.brokered(broker, &method, path, &query).await;
        }
        let credential = self.credential(tx).await?;
        let reply = call
            .send(
                &self.host.outbound,
                self.policy,
                credential.as_deref(),
                None,
                false,
                rest::TIMEOUT_MS,
            )
            .await
            .map_err(|e| {
                let message = match e {
                    aicos_outbound::Failure::Refused(m)
                    | aicos_outbound::Failure::Unavailable(m) => m,
                    aicos_outbound::Failure::TooLarge(n) => {
                        format!("the response is larger than {n} bytes")
                    }
                };
                safe_error(&message, credential.as_deref())
            })?;
        Ok(Output::event(
            json!({"status":reply.status,"contentType":reply.content_type,"truncated":reply.truncated,
                   "body":clipped(&reply.body,64 * 1024)}),
            json!({"connectionId":self.data["id"],"method":method,"path":path,
                   "status":reply.status,"responseSha256":reply.sha256}),
        ))
    }

    /// ADR-0207: the API's credential broker performs the read with a credential this worker
    /// never holds; the reply carries only the response and the receipt.
    async fn brokered(
        &self,
        broker: &reqwest::Url,
        method: &str,
        path: &str,
        query: &[(String, String)],
    ) -> ToolResult<Output> {
        let envelope = aicos_api_core::envelope::sign(
            &json!({"runId":self.scope.run_id,"tenantId":self.scope.tenant_id,"exp":self.scope.exp})
                .to_string(),
            &self.host.key,
        );
        let mut body =
            json!({"connectionId":self.data["id"],"method":method,"path":path,"toolSeq":self.seq});
        if !query.is_empty() {
            body["query"] = Value::Object(
                query
                    .iter()
                    .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                    .collect(),
            );
        }
        let url = broker
            .join(&format!(
                "v1/agent-runs/{}/brokered-calls",
                self.scope.run_id
            ))
            .map_err(|_| ToolError::input("the credential broker URL is invalid"))?;
        let response = self
            .host
            .http
            .post(url)
            .header("authorization", format!("Bearer {envelope}"))
            .header("content-type", "application/json")
            .timeout(std::time::Duration::from_secs(30))
            .body(body.to_string())
            .send()
            .await
            .map_err(|_| {
                ToolError::input("the credential broker is unavailable; nothing was sent")
            })?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|_| ToolError::input("the credential broker reply was cut off"))?;
        let reply: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            let code = reply["code"].as_str().unwrap_or("broker_refused");
            let detail = reply["detail"].as_str().unwrap_or("the call was refused");
            return Err(safe_error(
                &format!("the credential broker refused the call ({code}): {detail}"),
                None,
            ));
        }
        Ok(Output::event(
            json!({"status":reply["status"],"contentType":reply["contentType"],"truncated":reply["truncated"],
                   "body":clipped(reply["body"].as_str().unwrap_or(""),64 * 1024)}),
            json!({"connectionId":self.data["id"],"method":method,"path":path,
                   "status":reply["status"],"responseSha256":reply["responseSha256"],
                   "brokerReceiptId":reply["receiptId"],"credentialPath":"broker",
                   "credentialSource":reply["credentialSource"],"sponsorId":reply["sponsorId"],
                   "downstreamIdentity":reply["downstreamIdentity"]}),
        ))
    }

    async fn mcp(&self, tx: &mut Tx, entry: &Value, args: &Value) -> ToolResult<Output> {
        let tool = entry["tool"]
            .as_str()
            .ok_or_else(|| ToolError::input("unknown MCP tool"))?;
        if entry["spec"]["risk"] != "read" {
            let target = json!({"connectionId":self.data["id"],"alias":self.data["alias"],
                "tool":tool,"arguments":args});
            let reason = format!(
                "The agent asked to call the MCP tool {tool} on {} (run {}).",
                s(self.data, "alias"),
                self.scope.run_id
            );
            return self.request(
                tx, "mcp.call", &target, &reason, json!({"tool":tool}),
                "The tool was not called. People decide and execute this call; continue with your task.",
            ).await;
        }
        let credential = self.credential(tx).await?;
        let client = mcp::Client::new(
            s(&self.data["config"], "endpointUrl").into(),
            credential.clone(),
            self.policy,
            None,
        );
        let response = async {
            client.connect(&self.host.outbound).await?;
            client
                .call(
                    &self.host.outbound,
                    tool,
                    &aicos_js_json::stringify::ordinary(args),
                )
                .await
        }
        .await
        .map_err(|error| {
            let message = match error {
                mcp::Error::Protocol(m) | mcp::Error::Network(m) | mcp::Error::Transient(m) => m,
                mcp::Error::Rpc(units) => String::from_utf16_lossy(&units),
                mcp::Error::InvalidTool => "unknown MCP tool".into(),
            };
            safe_error(&message, credential.as_deref())
        })?;
        let data: Value = serde_json::from_str(&response)
            .map_err(|_| ToolError::input("the MCP server sent malformed JSON"))?;
        let event = json!({"connectionId":self.data["id"],"tool":tool,"isError":data["isError"]});
        Ok(Output::event(data, event))
    }

    async fn request(
        &self,
        tx: &mut Tx,
        action: &str,
        target: &Value,
        reason: &str,
        fields: Value,
        note: &str,
    ) -> ToolResult<Output> {
        let receipt = approval::request(tx, self.scope, self.run, action, target, reason).await?;
        let mut data =
            json!({"status":"approval pending","approvalRequestId":receipt["approvalId"]});
        data.as_object_mut()
            .expect("receipt object")
            .extend(fields.as_object().expect("request fields").clone());
        data["requiredApprovals"] = receipt["requiredApprovals"].clone();
        data["expiresAt"] = receipt["expiresAt"].clone();
        data["note"] = note.into();
        Ok(Output::event(
            data,
            json!({"approvalRequestId":receipt["approvalId"],"targetDigest":receipt["targetDigest"],
            "connectionId":self.data["id"]}),
        ))
    }
}

pub(super) async fn execute(
    host: &RunActivities,
    tx: &mut Tx,
    scope: &WorkEnvelope,
    run: &Value,
    entry: &Value,
    args: &Value,
    seq: i32,
) -> ToolResult<Output> {
    let data = &entry["connection"];
    if data["status"] != "active" {
        return Err(ToolError::input(format!(
            "the connection {} is {}",
            s(data, "alias"),
            s(data, "status")
        )));
    }
    let allow = host.loopback_integrations && data["allow_private_network"] == true;
    let connection = Connection {
        host,
        scope,
        run,
        data,
        policy: Policy {
            allow_loopback: allow,
            allow_private: allow,
        },
        seq,
    };
    if data["provider"] == "http" {
        connection.http(tx, args).await
    } else {
        connection.mcp(tx, entry, args).await
    }
}
