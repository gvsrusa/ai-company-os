//! Cowork 14d/14e on the hosted runtime (ADR-0242 and ADR-0243, Batch 7 addenda).
//!
//! A hosted run that is a session turn's run talks to the API's run-authenticated routes with
//! its own signed envelope as `Authorization: Bearer` (the same token the workflow carries), at the
//! API base `CREDENTIAL_BROKER_URL` names. Without that URL the run has no session features and
//! behaves as before. Every route binds to the run's own turn; nothing here names a turn.
//!
//! - [`RunActivities::session_turn`]: the run's turn identity (or none).
//! - [`RunActivities::session_gate`]: before a high-risk call of a session turn (an MCP write, a
//!   REST write or another approval-path tool) the run asks the person for an invocation decision
//!   bound to the call's canonical argument digest and the turn's effective-tool revision.
//! - [`RunActivities::session_question`] / [`RunActivities::session_answer`]: the `ask_person`
//!   tool asks a structured question and records the person's answer as the tool result.
//! - [`RunActivities::session_decision`]: how one request stands (the workflow polls it on
//!   durable timers, so a restart resumes the wait).
//! - [`RunActivities::consume_allow`]: `…/use` immediately before the effect (called by
//!   `runTool`); the API rechecks arguments, tool revision, grants, spend and `run_effect_fence()`.
//! - [`RunActivities::session_interjections`] / [`RunActivities::session_acknowledge`]: fetch at a
//!   model-step boundary (declaring `interjection.v1`) and acknowledge once the note was in that
//!   step's model input.
use super::{RunActivities, catalog, rejected, workspace};
use aicos_api_core::envelope::WorkEnvelope;
use ring::digest::{SHA256, digest};
use serde_json::{Map, Value, json};
use std::time::Duration;
use temporalio_common::error::ApplicationFailure;
use temporalio_sdk::activities::ActivityError;

type Result<T> = std::result::Result<T, ActivityError>;

/// The model-facing name of the question tool offered on session turns.
pub const QUESTION_TOOL: &str = "ask_person";
const PROMPT_MAX: usize = 2000;
const LABEL_MAX: usize = 200;
const OPTIONS_MAX: usize = 20;
const ARGUMENTS_MAX: usize = 8000;

/// The `ask_person` tool as the model sees it.
pub fn question_spec() -> Value {
    json!({"name":QUESTION_TOOL,
        "description":"Ask the person who started this turn a question and wait for the answer. Use it only when you cannot continue sensibly without their input. Give 2-20 short options for a choice, or none for a free-text answer. They may decline or not answer in time; then continue without it.",
        "parameters":{"type":"object","properties":{
            "prompt":{"type":"string","description":"The question (at most 2000 characters)"},
            "options":{"type":"array","items":{"type":"string"},"description":"Choices (2-20, each at most 200 characters); omit for a free-text answer"},
            "multiple":{"type":"boolean","description":"Whether more than one option may be chosen"}},
            "required":["prompt"]}})
}

/// Keys sorted at every level, so equal arguments always have one digest.
fn canonical(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            Value::Object(
                keys.into_iter()
                    .map(|k| (k.clone(), canonical(&o[k])))
                    .collect::<Map<_, _>>(),
            )
        }
        Value::Array(a) => Value::Array(a.iter().map(canonical).collect()),
        other => other.clone(),
    }
}

/// `sha256:` of the canonical arguments of one call (what an allow is bound to).
pub fn arguments_digest(args: &Value) -> String {
    let body = canonical(args).to_string();
    format!(
        "sha256:{}",
        hex::encode(digest(
            &SHA256,
            format!("aicos invocation arguments v1\n{body}").as_bytes()
        ))
    )
}

/// A stable client request ID for one call of one run: a retried activity asks again with the
/// same key and the API replays the original request.
pub fn client_id(run: &str, seq: i64, kind: &str) -> String {
    let d = digest(
        &SHA256,
        format!("aicos session request v1\n{run}\n{seq}\n{kind}").as_bytes(),
    );
    let mut b: [u8; 16] = d.as_ref()[..16].try_into().unwrap_or([0; 16]);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(b).to_string()
}

fn secret_key(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    [
        "token",
        "secret",
        "password",
        "passwd",
        "authorization",
        "apikey",
        "api_key",
        "credential",
        "cookie",
        "private",
    ]
    .iter()
    .any(|w| k.contains(w))
}

/// The arguments as shown on the decision card: values under secret-looking keys replaced,
/// long text clipped, bounded in size. The digest always covers the real arguments.
pub fn redacted(args: &Value) -> Value {
    fn walk(v: &Value, depth: usize) -> Value {
        match v {
            Value::Object(o) => Value::Object(
                o.iter()
                    .map(|(k, v)| {
                        let shown = if secret_key(k) {
                            json!("[redacted]")
                        } else if depth > 6 {
                            json!("[nested]")
                        } else {
                            walk(v, depth + 1)
                        };
                        (k.clone(), shown)
                    })
                    .collect(),
            ),
            Value::Array(a) => {
                Value::Array(a.iter().take(50).map(|v| walk(v, depth + 1)).collect())
            }
            Value::String(s) if s.chars().count() > 500 => {
                json!(format!("{}…", s.chars().take(500).collect::<String>()))
            }
            other => other.clone(),
        }
    }
    let shown = match args {
        Value::Object(_) => walk(args, 0),
        other => json!({ "value": walk(other, 0) }),
    };
    if shown.to_string().chars().count() <= ARGUMENTS_MAX {
        shown
    } else {
        json!({"summary":"The arguments are too long to show here; their digest is bound to this decision."})
    }
}

fn unavailable(message: impl Into<String>) -> ActivityError {
    ActivityError::application(
        ApplicationFailure::builder(message.into())
            .type_name("RunApiUnavailable".into())
            .build(),
    )
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The detail of an API refusal, bounded.
fn detail(body: &Value) -> String {
    clip(
        body["detail"]
            .as_str()
            .or(body["title"].as_str())
            .unwrap_or("the request was refused"),
        300,
    )
}

impl RunActivities {
    /// One run-authenticated API call. `Ok(None)` when this deployment names no API base;
    /// `Err` when nothing usable came back (the caller decides whether that is safe to retry).
    async fn run_api(
        &self,
        token: &str,
        scope: &WorkEnvelope,
        post: bool,
        path: &str,
        body: Option<&Value>,
    ) -> std::result::Result<Option<(u16, Value)>, String> {
        let Some(base) = &self.broker else {
            return Ok(None);
        };
        let url = base
            .join(&format!("v1/agent-runs/{}/{path}", scope.run_id))
            .map_err(|_| "the API URL is invalid".to_owned())?;
        let mut req = if post {
            self.http.post(url)
        } else {
            self.http.get(url)
        }
        .header("authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(30));
        if let Some(b) = body {
            req = req
                .header("content-type", "application/json")
                .body(b.to_string());
        }
        let res = req.send().await.map_err(|e| {
            format!(
                "the API did not answer ({})",
                if e.is_connect() {
                    "unreachable"
                } else {
                    "no reply"
                }
            )
        })?;
        let status = res.status().as_u16();
        let text = res
            .text()
            .await
            .map_err(|_| "the API reply was cut off".to_owned())?;
        if status >= 500 {
            return Err(format!("the API failed ({status})"));
        }
        Ok(Some((
            status,
            serde_json::from_str(&text).unwrap_or(Value::Null),
        )))
    }

    /// `sessionTurn`: the turn this run belongs to, or `null` (not a session turn, or no API).
    pub(super) async fn session_turn(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        match self
            .run_api(token, &scope, false, "session-turn", None)
            .await
        {
            Ok(Some((200, body))) if body["turnId"].is_string() => Ok(json!({
                "turnId":body["turnId"],"sessionId":body["sessionId"],
                "toolRevision":body["toolRevision"],"state":body["state"]})),
            Ok(_) => Ok(Value::Null),
            Err(e) => Err(unavailable(e)),
        }
    }

    /// `sessionGate`: whether this call of a session turn needs a person's decision first and,
    /// if so, the request asked for it. `{gate:false}` leaves the call to `runTool` unchanged.
    pub(super) async fn session_gate(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let seq = workspace::seq(&input)?;
        let raw = workspace::s(&input["call"], "name");
        let args = &input["call"]["arguments"];
        let turn = &input["turn"];
        let mut tx = self.transaction(&scope).await?;
        let run = workspace::run(&mut tx, &scope).await?;
        let original = raw.chars().take(64).collect::<String>();
        let name = run["effective_tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find(|g| catalog::model_name(g) == original)
            .unwrap_or(&original)
            .to_owned();
        let granted = run["effective_tools"]
            .as_array()
            .is_some_and(|a| a.iter().any(|g| g == catalog::grant(&name)));
        let entry = catalog::integration(&mut tx, workspace::s(&run, "company_id"), &name).await?;
        tx.commit().await?;
        // Refusals of an ungranted or unknown tool stay with runTool: a decision cannot grant it.
        if !granted
            || input["call"]["invalid"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        {
            return Ok(json!({"gate":false}));
        }
        let spec = entry
            .as_ref()
            .map(|e| e["spec"].clone())
            .unwrap_or_else(|| catalog::builtins()[catalog::grant(&name)].clone());
        let read_call = entry.as_ref().is_some_and(|e| e.get("tool").is_none())
            && workspace::s(args, "method").eq_ignore_ascii_case("GET");
        if spec["risk"] != "high" || read_call {
            return Ok(json!({"gate":false}));
        }
        let (destination, what) = match &entry {
            Some(e) if e.get("tool").is_some() => (
                format!(
                    "MCP tool {} on \"{}\"",
                    workspace::s(e, "tool"),
                    workspace::s(&e["connection"], "display_name")
                ),
                "calls this MCP tool once",
            ),
            Some(e) => (
                format!(
                    "{} {} on \"{}\"",
                    workspace::s(args, "method").to_uppercase(),
                    clip(workspace::s(args, "path"), 200),
                    workspace::s(&e["connection"], "display_name")
                ),
                "makes this REST request once",
            ),
            None => (format!("The {name} tool"), "makes this call once"),
        };
        let approval = spec["approvalAction"].is_string();
        let allow = if approval {
            format!(
                "The employee {what}; it records an approval request that people with approval authority decide and execute."
            )
        } else {
            format!("The employee {what}.")
        };
        let digest_args = arguments_digest(args);
        let revision = workspace::s(turn, "toolRevision").to_owned();
        let body = json!({
            "clientRequestId": client_id(&scope.run_id, i64::from(seq), "invocation"),
            "kind": "invocation",
            "expiresInSeconds": input["expiresInSeconds"].as_i64().unwrap_or(900).clamp(30, 86_400),
            "toolSeq": seq,
            "tool": clip(&name, 128),
            "argumentsRedacted": redacted(args),
            "argumentsDigest": digest_args,
            "toolRevision": revision,
            "destination": clip(&destination, 300),
            "scope": "One call by this turn's run, with exactly these arguments",
            "consequences": {
                "allow": clip(&allow, 500),
                "deny": "The call is not made; the employee is told it was denied and continues without it.",
            },
        });
        match self
            .run_api(token, &scope, true, "session-decisions", Some(&body))
            .await
        {
            Ok(Some((200 | 201, r))) if r["id"].is_string() => Ok(json!({
                "gate":true,"requestId":r["id"],"status":r["status"],
                "argumentsDigest":digest_args,"toolRevision":revision})),
            Ok(Some((_, r))) => Ok(json!({"gate":true,
                "refused":format!("a person's decision could not be requested ({}): {}",
                    r["code"].as_str().unwrap_or("refused"), detail(&r))})),
            Ok(None) => Ok(json!({"gate":true,
                "refused":"this deployment cannot ask the session for a decision"})),
            Err(e) => Err(unavailable(e)),
        }
    }

    /// `sessionQuestion`: ask the person the `ask_person` call's question. Records the call's
    /// `TOOL_REQUESTED` and `TOOL_ALLOWED` (with the request) or `TOOL_REJECTED`.
    pub(super) async fn session_question(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let seq = workspace::seq(&input)?;
        let args = &input["call"]["arguments"];
        let asked = question_body(args).map(|mut b| {
            b["clientRequestId"] = json!(client_id(&scope.run_id, i64::from(seq), "question"));
            b["expiresInSeconds"] = json!(
                input["expiresInSeconds"]
                    .as_i64()
                    .unwrap_or(900)
                    .clamp(30, 86_400)
            );
            b
        });
        let outcome = match asked {
            Err(why) => Err(why),
            Ok(body) => match self
                .run_api(token, &scope, true, "session-decisions", Some(&body))
                .await
            {
                Ok(Some((200 | 201, r))) if r["id"].is_string() => Ok(r),
                Ok(Some((_, r))) => Err(format!(
                    "the question could not be asked ({}): {}",
                    r["code"].as_str().unwrap_or("refused"),
                    detail(&r)
                )),
                Ok(None) => Err("this deployment cannot ask the session a question".into()),
                Err(e) => return Err(unavailable(e)),
            },
        };
        let mut tx = self.transaction(&scope).await?;
        let run = workspace::run(&mut tx, &scope).await?;
        let company = workspace::s(&run, "company_id").to_owned();
        let emit = |delta: i32, kind: &'static str, mut payload: Value| {
            payload["tool"] = json!(QUESTION_TOOL);
            (seq + delta, kind, payload)
        };
        let preview = super::tool::preview(&args.to_string());
        let mut events = vec![emit(
            0,
            "TOOL_REQUESTED",
            json!({"argumentsPreview":preview}),
        )];
        let reply = match &outcome {
            Ok(r) => {
                events.push(emit(
                    1,
                    "TOOL_ALLOWED",
                    json!({"decisionRequestId":r["id"]}),
                ));
                json!({"requestId":r["id"],"status":r["status"]})
            }
            Err(why) => {
                events.push(emit(1, "TOOL_REJECTED", json!({"reason":why})));
                json!({"refused":why})
            }
        };
        for (at, kind, payload) in events {
            workspace::emit(&mut tx, &scope, &company, at, kind, &payload).await?;
        }
        tx.commit().await?;
        Ok(reply)
    }

    /// `sessionDecision`: how one of this run's requests stands. An API that does not answer
    /// reads as still pending, so the durable wait simply polls again.
    pub(super) async fn session_decision(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let id = workspace::s(&input, "requestId");
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(rejected("EnvelopeRejected", "a request id is required"));
        }
        match self
            .run_api(
                token,
                &scope,
                false,
                &format!("session-decisions/{id}"),
                None,
            )
            .await
        {
            Ok(Some((200, r))) => Ok(json!({"status":r["status"],"answer":r["answer"]})),
            Ok(Some((404, _))) | Ok(None) => Ok(json!({"status":"closed"})),
            Ok(Some((401, _))) => Err(rejected(
                "EnvelopeRejected",
                "the API refused this run's envelope",
            )),
            Ok(Some(_)) | Err(_) => Ok(json!({"status":"pending","unavailable":true})),
        }
    }

    /// `sessionAnswer`: record the question's outcome as the `ask_person` result.
    pub(super) async fn session_answer(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let seq = workspace::seq(&input)?;
        let status = workspace::s(&input["decision"], "status");
        let answer = &input["decision"]["answer"];
        let labels = question_labels(&input["call"]["arguments"]);
        let text = match status {
            "answered" => match answer["text"].as_str() {
                Some(t) => format!("The person answered: {t}"),
                None => format!(
                    "The person chose: {}",
                    answer["optionIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(|id| labels
                            .iter()
                            .find(|(i, _)| i == id)
                            .map_or(id.to_owned(), |(_, l)| l.clone()))
                        .collect::<Vec<_>>()
                        .join("; ")
                ),
            },
            "declined" => "The person declined to answer. Continue without their answer.".into(),
            "expired" => {
                "No answer arrived before the question expired. Continue without it.".into()
            }
            _ => "The question closed without an answer. Continue without it.".into(),
        };
        let mut tx = self.transaction(&scope).await?;
        let run = workspace::run(&mut tx, &scope).await?;
        workspace::emit(
            &mut tx,
            &scope,
            workspace::s(&run, "company_id"),
            seq + 2,
            "TOOL_SUCCEEDED",
            &json!({"tool":QUESTION_TOOL,"decisionRequestId":input["requestId"],
                "outcome":status,"resultPreview":super::tool::preview(&text)}),
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"content":text,"allowed":true}))
    }

    /// `…/use` for an allowed invocation, immediately before its effect. `Ok(Ok(id))` authorizes
    /// exactly one dispatch; `Ok(Err((reason, held)))` refuses it (`held`: an earlier attempt
    /// already consumed the allow, so its outcome is held for reconciliation, never repeated).
    pub(super) async fn consume_allow(
        &self,
        token: &str,
        scope: &WorkEnvelope,
        decision: &Value,
        args: &Value,
    ) -> Result<std::result::Result<String, (String, bool)>> {
        let status = workspace::s(decision, "status");
        if status != "allowed" {
            let why = match status {
                "denied" => "a person in the session denied this call".to_owned(),
                "expired" => "the permission request expired before anyone decided".to_owned(),
                "refused" => workspace::s(decision, "reason").to_owned(),
                _ => "the turn ended before anyone decided on this call".to_owned(),
            };
            return Ok(Err((why, false)));
        }
        let id = workspace::s(decision, "requestId");
        if uuid::Uuid::parse_str(id).is_err() {
            return Ok(Err(("the permission request is unknown".into(), false)));
        }
        let body = json!({"argumentsDigest":arguments_digest(args),
            "toolRevision":workspace::s(decision, "toolRevision")});
        match self
            .run_api(token, scope, true, &format!("session-decisions/{id}/use"), Some(&body))
            .await
        {
            Ok(Some((200, r))) if r["result"] == "authorized" => Ok(Ok(id.to_owned())),
            Ok(Some((_, r))) if r["code"] == "session_invocation_used" => Ok(Err((
                "this call's single permitted use was already taken by an interrupted attempt; its outcome is held for reconciliation and it was not repeated".into(),
                true,
            ))),
            Ok(Some((_, r))) => Ok(Err((
                format!(
                    "the permission no longer applies ({}): {}",
                    r["code"].as_str().unwrap_or("refused"),
                    detail(&r)
                ),
                false,
            ))),
            Ok(None) => Ok(Err((
                "this deployment cannot confirm the session's permission".into(),
                false,
            ))),
            // The use may or may not have been recorded: the call is not made either way.
            Err(e) => Ok(Err((format!("the permission could not be confirmed: {e}"), true))),
        }
    }

    /// `sessionInterjections`: the notes sent to this run's turn and not yet settled. The fetch
    /// declares `interjection.v1` for the turn. No answer means no notes this step.
    pub(super) async fn session_interjections(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let items = match self
            .run_api(token, &scope, false, "interjections", None)
            .await
        {
            Ok(Some((200, r))) => r["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|i| {
                    i["id"].is_string() && i["body"].is_string() && i["payloadDigest"].is_string()
                })
                .map(|i| json!({"id":i["id"],"body":i["body"],"payloadDigest":i["payloadDigest"]}))
                .collect::<Vec<_>>(),
            _ => vec![],
        };
        Ok(json!({ "items": items }))
    }

    /// `sessionAcknowledge`: delivered (the note was in that step's model input) or refused.
    pub(super) async fn session_acknowledge(&self, input: Value) -> Result<Value> {
        let token = workspace::s(&input, "token");
        let scope = self.envelope(token)?;
        let id = workspace::s(&input, "id");
        if uuid::Uuid::parse_str(id).is_err() {
            return Ok(json!({"acknowledged":false}));
        }
        let mut body = json!({"payloadDigest":input["payloadDigest"],"outcome":input["outcome"]});
        if let Some(r) = input["reason"].as_str() {
            body["reason"] = json!(clip(r, 500));
        }
        match self
            .run_api(
                token,
                &scope,
                true,
                &format!("interjections/{id}/acknowledgement"),
                Some(&body),
            )
            .await
        {
            Ok(Some((200, r))) => Ok(json!({"acknowledged":true,"state":r["state"]})),
            Ok(Some((_, r))) => Ok(json!({"acknowledged":false,"code":r["code"]})),
            Ok(None) => Ok(json!({"acknowledged":false})),
            Err(e) => Err(unavailable(e)),
        }
    }
}

/// The API body of an `ask_person` call, or why it cannot be asked.
fn question_body(args: &Value) -> std::result::Result<Value, String> {
    let prompt = args["prompt"].as_str().map(str::trim).unwrap_or("");
    if prompt.is_empty() || prompt.chars().count() > PROMPT_MAX {
        return Err(format!("prompt must be 1-{PROMPT_MAX} characters"));
    }
    let labels = question_labels(args);
    match args.get("options") {
        None | Some(Value::Null) => {}
        Some(Value::Array(a)) if a.len() == labels.len() => {}
        _ => {
            return Err(format!(
                "options must be 2-{OPTIONS_MAX} strings of 1-{LABEL_MAX} characters"
            ));
        }
    }
    if labels.is_empty() {
        return Ok(json!({"kind":"question","prompt":prompt,"mode":"text"}));
    }
    if !(2..=OPTIONS_MAX).contains(&labels.len()) {
        return Err(format!(
            "options must be 2-{OPTIONS_MAX} strings of 1-{LABEL_MAX} characters"
        ));
    }
    let options: Vec<Value> = labels
        .iter()
        .map(|(id, label)| json!({"id":id,"label":label}))
        .collect();
    if args["multiple"] == true {
        Ok(
            json!({"kind":"question","prompt":prompt,"mode":"multiple","options":options,
            "minSelections":1,"maxSelections":options.len()}),
        )
    } else {
        Ok(json!({"kind":"question","prompt":prompt,"mode":"single","options":options}))
    }
}

/// `(id, label)` of each valid option, ids `o1`, `o2`, … in order.
fn question_labels(args: &Value) -> Vec<(String, String)> {
    args["options"]
        .as_array()
        .into_iter()
        .flatten()
        .map_while(|o| o.as_str().map(str::trim))
        .take_while(|l| (1..=LABEL_MAX).contains(&l.chars().count()))
        .enumerate()
        .map(|(i, l)| (format!("o{}", i + 1), l.to_owned()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equal_arguments_have_one_digest() {
        let a = json!({"b":1,"a":{"y":[1,{"q":2,"p":1}],"x":"s"}});
        let b = json!({"a":{"x":"s","y":[1,{"p":1,"q":2}]},"b":1});
        assert_eq!(arguments_digest(&a), arguments_digest(&b));
        assert_ne!(arguments_digest(&a), arguments_digest(&json!({"b":2})));
        assert!(arguments_digest(&a).starts_with("sha256:"));
        assert_eq!(arguments_digest(&a).len(), 71);
    }

    #[test]
    fn client_ids_are_stable_uuids_per_call() {
        let r = "0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b";
        let a = client_id(r, 5, "invocation");
        assert_eq!(a, client_id(r, 5, "invocation"));
        assert_ne!(a, client_id(r, 8, "invocation"));
        assert_ne!(a, client_id(r, 5, "question"));
        let u = uuid::Uuid::parse_str(&a).unwrap();
        assert_eq!(u.get_version_num(), 4);
    }

    #[test]
    fn secrets_are_redacted_and_size_is_bounded() {
        let shown = redacted(&json!({"path":"/v1/x","apiKey":"k","body":{"password":"p","n":1}}));
        assert_eq!(shown["apiKey"], "[redacted]");
        assert_eq!(shown["body"]["password"], "[redacted]");
        assert_eq!(shown["body"]["n"], 1);
        assert_eq!(redacted(&json!("x"))["value"], "x");
        let huge =
            json!({"items": (0..40).map(|i| "y".repeat(400) + &i.to_string()).collect::<Vec<_>>()});
        assert!(redacted(&huge).to_string().chars().count() <= ARGUMENTS_MAX);
    }

    #[test]
    fn questions_are_shaped_for_the_api() {
        assert_eq!(
            question_body(&json!({"prompt":"Why?"})).unwrap(),
            json!({"kind":"question","prompt":"Why?","mode":"text"})
        );
        let single = question_body(&json!({"prompt":"Which?","options":["EU","US"]})).unwrap();
        assert_eq!(single["mode"], "single");
        assert_eq!(single["options"][1], json!({"id":"o2","label":"US"}));
        let many =
            question_body(&json!({"prompt":"Which?","options":["a","b","c"],"multiple":true}))
                .unwrap();
        assert_eq!(many["maxSelections"], 3);
        for bad in [
            json!({}),
            json!({"prompt":""}),
            json!({"prompt":"x","options":["only"]}),
            json!({"prompt":"x","options":["a",""]}),
            json!({"prompt":"x","options":["a",3]}),
            json!({"prompt":"x","options":"a"}),
        ] {
            assert!(question_body(&bad).is_err(), "{bad}");
        }
    }
}
