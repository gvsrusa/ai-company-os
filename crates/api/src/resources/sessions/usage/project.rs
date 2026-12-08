//! The pure projection of a run's ledger rows into logical model calls. A logical call is one
//! model step of the run (the ledger's `step`, the sequence of its `MODEL_REQUESTED` event); its
//! attempts are the physical provider call attempts (route fallback, key rotation, activity
//! retry) in the order they were authorized. Each reservation appears once, with the key-rotation
//! disposition that names it; a refused reference (nothing reserved) is listed but never charged.
use serde_json::{Value, json};

pub(super) struct Projection {
    pub calls: Vec<Value>,
    pub context: Value,
    pub observed_at: Value,
}

fn int(v: &Value) -> Option<i64> {
    v.as_i64()
}

fn text(v: &Value) -> Option<&str> {
    v.as_str()
}

/// `provider` and `model` of a route `provider:model` (`openai-compatible:alias:model` keeps
/// `alias:model` as the model).
pub(super) fn split_route(route: &str) -> (String, Option<String>) {
    match route.split_once(':') {
        Some((p, m)) if !m.is_empty() => (p.to_owned(), Some(m.to_owned())),
        _ => (route.to_owned(), None),
    }
}

/// The step and activity attempt of a key-rotation call key `<step>:<attempt>:<route n>[...]`.
pub(super) fn call_key_parts(key: &str) -> Option<(String, i64)> {
    let mut it = key.split(':');
    let step = it.next().filter(|s| !s.is_empty())?;
    let attempt = it.next().and_then(|a| a.parse().ok()).unwrap_or(1);
    Some((step.to_owned(), attempt))
}

/// Numeric steps order numerically; anything else after them, by text.
fn step_order(step: &str) -> (u8, i64, String) {
    match step.parse::<i64>() {
        Ok(n) => (0, n, String::new()),
        Err(_) => (1, 0, step.to_owned()),
    }
}

/// Integer fields of a recorded `MODEL_REQUESTED` window; anything else is `null`.
fn window(w: &Value) -> Value {
    let n = |f: &str| {
        w[f].as_i64()
            .filter(|n| (0..=9_007_199_254_740_991).contains(n))
            .map_or(Value::Null, |n| json!(n))
    };
    json!({"messagesSent": n("messagesSent"), "messagesTotal": n("messagesTotal"),
        "bytesSent": n("bytesSent"), "bytesTotal": n("bytesTotal")})
}

struct Row {
    step: String,
    temporal: i64,
    at: String,
    key_sequence: i64,
    key: String,
    out: Value,
}

fn attempt_row(a: &Value) -> Option<Row> {
    let step = text(&a["step"])?.to_owned();
    let route = text(&a["route"])?.to_owned();
    let state = text(&a["state"])?;
    let (provider, model) = split_route(&route);
    let settled = state == "settled";
    // A hold is open while `held` and kept when `ambiguous`; it is never also a settlement.
    let held = matches!(state, "held" | "ambiguous");
    Some(Row {
        temporal: int(&a["temporal"]).unwrap_or(1),
        at: text(&a["at"]).unwrap_or_default().to_owned(),
        key_sequence: int(&a["keySequence"]).unwrap_or(0),
        key: text(&a["key"]).unwrap_or_default().to_owned(),
        out: json!({
            "sequence": null,
            "route": route,
            "provider": provider,
            "model": model,
            "reservation": state,
            "disposition": a["disposition"],
            "httpStatus": a["httpStatus"],
            "inputTokens": if settled { a["inputTokens"].clone() } else { Value::Null },
            "outputTokens": if settled { a["outputTokens"].clone() } else { Value::Null },
            "reservedMicros": a["reservedMicros"],
            "heldMicros": if held { a["reservedMicros"].clone() } else { json!(0) },
            "settledMicros": if settled { a["settledMicros"].clone() } else { Value::Null },
            "free": a["free"],
            "at": a["at"],
            "resolvedAt": a["resolvedAt"],
        }),
        step,
    })
}

fn refused_row(a: &Value) -> Option<Row> {
    let (step, temporal) = call_key_parts(text(&a["callKey"])?)?;
    let route = text(&a["route"])?.to_owned();
    let (provider, model) = split_route(&route);
    Some(Row {
        step,
        temporal,
        at: text(&a["at"]).unwrap_or_default().to_owned(),
        key_sequence: int(&a["keySequence"]).unwrap_or(0),
        key: String::new(),
        out: json!({
            "sequence": null,
            "route": route,
            "provider": provider,
            "model": model,
            "reservation": "none",
            "disposition": if a["state"] == "claimed" { Value::Null } else { a["disposition"].clone() },
            "httpStatus": a["httpStatus"],
            "inputTokens": null,
            "outputTokens": null,
            "reservedMicros": null,
            "heldMicros": 0,
            "settledMicros": null,
            "free": null,
            "at": a["at"],
            "resolvedAt": a["resolvedAt"],
        }),
    })
}

fn call_outcome(attempts: &[Value]) -> &'static str {
    let has = |s: &str| attempts.iter().any(|a| a["reservation"] == s);
    if has("settled") {
        "settled"
    } else if has("ambiguous") {
        "uncertain"
    } else if has("held") {
        "pending"
    } else {
        "notServed"
    }
}

pub(super) fn project(
    attempts: &[Value],
    refused: &[Value],
    windows: &[(i32, Value)],
    limits: &[(String, Option<i32>)],
) -> Projection {
    let mut rows: Vec<Row> = attempts
        .iter()
        .filter_map(attempt_row)
        .chain(refused.iter().filter_map(refused_row))
        .collect();
    rows.sort_by(|a, b| {
        (
            step_order(&a.step),
            a.temporal,
            &a.at,
            a.key_sequence,
            &a.key,
        )
            .cmp(&(
                step_order(&b.step),
                b.temporal,
                &b.at,
                b.key_sequence,
                &b.key,
            ))
    });
    let mut observed: Option<String> = None;
    let mut calls: Vec<Value> = Vec::new();
    let mut current: Option<(String, Vec<Value>)> = None;
    let flush = |c: Option<(String, Vec<Value>)>, calls: &mut Vec<Value>| {
        let Some((step, list)) = c else { return };
        let requested = list[0]["route"].clone();
        let served = list
            .iter()
            .rev()
            .find(|a| a["reservation"] == "settled")
            .cloned();
        let window = step
            .parse::<i32>()
            .ok()
            .and_then(|n| windows.iter().find(|(s, _)| *s == n))
            .map_or(Value::Null, |(_, w)| window(w));
        let served_route = served.as_ref().map_or(Value::Null, |a| a["route"].clone());
        calls.push(json!({
            "callId": step,
            "requestedRoute": requested,
            "servedRoute": served_route,
            "fellBack": !served_route.is_null() && served_route != requested,
            "outcome": call_outcome(&list),
            "contextTokens": served.as_ref().map_or(Value::Null, |a| a["inputTokens"].clone()),
            "window": window,
            "attempts": list,
        }));
    };
    for r in rows {
        for t in [&r.out["at"], &r.out["resolvedAt"]] {
            if let Some(s) = t.as_str()
                && observed.as_deref().is_none_or(|o| s > o)
            {
                observed = Some(s.to_owned());
            }
        }
        match &mut current {
            Some((step, list)) if *step == r.step => {
                let mut out = r.out;
                out["sequence"] = json!(list.len() + 1);
                list.push(out);
            }
            _ => {
                flush(current.take(), &mut calls);
                let mut out = r.out;
                out["sequence"] = json!(1);
                current = Some((r.step, vec![out]));
            }
        }
    }
    flush(current.take(), &mut calls);
    // The latest logical call (by step, not by when its settlement arrived) with an observed
    // context: a late settlement of an earlier call never moves the gauge backwards.
    let context = calls
        .iter()
        .rev()
        .find_map(|c| {
            let tokens = c["contextTokens"].as_i64()?;
            let route = c["servedRoute"].as_str()?;
            let served = c["attempts"]
                .as_array()?
                .iter()
                .rev()
                .find(|a| a["reservation"] == "settled")?;
            let limit = limits
                .iter()
                .find(|(r, _)| r == route)
                .and_then(|(_, l)| *l);
            Some(json!({
                "callId": c["callId"],
                "route": route,
                "occupiedTokens": tokens,
                "limitTokens": limit,
                "limitSource": if limit.is_some() { json!("declared") } else { Value::Null },
                "observedAt": served["resolvedAt"],
            }))
        })
        .unwrap_or(Value::Null);
    Projection {
        calls,
        context,
        observed_at: observed.map_or(Value::Null, Value::String),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(step: &str, temporal: i64, key: &str, route: &str, state: &str, at: &str) -> Value {
        json!({"step":step,"temporal":temporal,"key":key,"route":route,"state":state,
            "keySequence":null,"disposition":null,"httpStatus":null,
            "inputTokens": if state=="settled" {json!(100)} else {Value::Null},
            "outputTokens": if state=="settled" {json!(20)} else {Value::Null},
            "reservedMicros":50,"settledMicros": if state=="settled" {json!(7)} else {Value::Null},
            "free":false,"at":at,"resolvedAt":at})
    }

    #[test]
    fn rate_limit_then_fallback_then_success_is_one_call_served_by_the_fallback() {
        let mut limited = res(
            "7",
            1,
            "r:7:1:1",
            "openai-compatible:a:m1",
            "released",
            "2026-12-08T10:00:00.000Z",
        );
        limited["disposition"] = json!("rateLimited");
        limited["httpStatus"] = json!(429);
        limited["keySequence"] = json!(1);
        let ok = res(
            "7",
            1,
            "r:7:1:2",
            "ollama:qwen3:4b",
            "settled",
            "2026-12-08T10:00:01.000Z",
        );
        let p = project(
            &[ok, limited],
            &[],
            &[(7, json!({"messagesSent":3,"bytesSent":10}))],
            &[("ollama:qwen3:4b".into(), Some(8000))],
        );
        assert_eq!(p.calls.len(), 1);
        let c = &p.calls[0];
        assert_eq!(c["requestedRoute"], "openai-compatible:a:m1");
        assert_eq!(c["servedRoute"], "ollama:qwen3:4b");
        assert_eq!(c["fellBack"], true);
        assert_eq!(c["outcome"], "settled");
        assert_eq!(c["attempts"][0]["sequence"], 1);
        assert_eq!(c["attempts"][0]["disposition"], "rateLimited");
        assert_eq!(c["attempts"][0]["heldMicros"], 0);
        assert_eq!(c["attempts"][1]["settledMicros"], 7);
        assert_eq!(c["window"]["messagesSent"], 3);
        assert_eq!(c["window"]["messagesTotal"], Value::Null);
        assert_eq!(p.context["occupiedTokens"], 100);
        assert_eq!(p.context["limitTokens"], 8000);
        assert_eq!(p.context["limitSource"], "declared");
        assert_eq!(p.observed_at, "2026-12-08T10:00:01.000Z");
    }

    #[test]
    fn an_ambiguous_call_keeps_its_hold_and_has_no_settlement_or_context() {
        let a = res(
            "3",
            1,
            "r:3:1:1",
            "test:scripted",
            "ambiguous",
            "2026-12-08T10:00:00.000Z",
        );
        let p = project(&[a], &[], &[], &[]);
        let at = &p.calls[0]["attempts"][0];
        assert_eq!(p.calls[0]["outcome"], "uncertain");
        assert_eq!(at["heldMicros"], 50);
        assert_eq!(at["settledMicros"], Value::Null);
        assert_eq!(at["inputTokens"], Value::Null);
        assert_eq!(p.calls[0]["servedRoute"], Value::Null);
        assert_eq!(p.context, Value::Null);
    }

    #[test]
    fn missing_tokens_and_unknown_limit_stay_null() {
        let mut a = res(
            "2",
            1,
            "r:2:1:1",
            "test:scripted",
            "settled",
            "2026-12-08T10:00:00.000Z",
        );
        a["inputTokens"] = Value::Null;
        a["outputTokens"] = Value::Null;
        let mut b = res(
            "1",
            1,
            "r:1:1:1",
            "test:scripted",
            "settled",
            "2026-12-08T10:00:05.000Z",
        );
        b["inputTokens"] = json!(40);
        let p = project(&[a, b], &[], &[], &[]);
        assert_eq!(p.calls[1]["contextTokens"], Value::Null);
        // The latest call has no observed context, so the gauge shows the earlier one, labelled.
        assert_eq!(p.context["callId"], "1");
        assert_eq!(p.context["occupiedTokens"], 40);
        assert_eq!(p.context["limitTokens"], Value::Null);
        assert_eq!(p.context["limitSource"], Value::Null);
    }

    #[test]
    fn out_of_order_settlement_never_moves_the_context_backwards() {
        // Step 10 settled first; step 9's late settlement arrives afterwards.
        let mut late = res(
            "9",
            1,
            "r:9:1:1",
            "test:scripted",
            "settled",
            "2026-12-08T10:00:09.000Z",
        );
        late["inputTokens"] = json!(900);
        let mut newer = res(
            "10",
            1,
            "r:10:1:1",
            "test:scripted",
            "settled",
            "2026-12-08T10:00:02.000Z",
        );
        newer["inputTokens"] = json!(1000);
        let p = project(&[newer, late], &[], &[], &[]);
        assert_eq!(p.calls[0]["callId"], "9");
        assert_eq!(p.calls[1]["callId"], "10");
        assert_eq!(p.context["occupiedTokens"], 1000);
    }

    #[test]
    fn a_refused_reference_is_listed_with_no_charge_and_the_same_call() {
        let refused = json!({"callKey":"4:1:1","keySequence":1,"route":"openai-compatible:a:m",
            "state":"finished","disposition":"refused","httpStatus":null,
            "at":"2026-12-08T10:00:00.000Z","resolvedAt":"2026-12-08T10:00:00.000Z"});
        let mut ok = res(
            "4",
            1,
            "r:4:1:1:r2",
            "openai-compatible:a:m",
            "settled",
            "2026-12-08T10:00:00.500Z",
        );
        ok["keySequence"] = json!(2);
        ok["disposition"] = json!("ok");
        let p = project(&[ok], &[refused], &[], &[]);
        assert_eq!(p.calls.len(), 1);
        let list = p.calls[0]["attempts"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["reservation"], "none");
        assert_eq!(list[0]["reservedMicros"], Value::Null);
        assert_eq!(list[1]["disposition"], "ok");
        assert_eq!(p.calls[0]["fellBack"], false);
    }

    #[test]
    fn the_projection_is_deterministic_whatever_the_row_order() {
        let a = res(
            "1",
            1,
            "r:1:1:1",
            "test:scripted",
            "settled",
            "2026-12-08T10:00:00.000Z",
        );
        let b = res(
            "2",
            1,
            "r:2:1:1",
            "test:scripted",
            "held",
            "2026-12-08T10:00:01.000Z",
        );
        let one = project(&[a.clone(), b.clone()], &[], &[], &[]);
        let two = project(&[b, a], &[], &[], &[]);
        assert_eq!(json!(one.calls).to_string(), json!(two.calls).to_string());
        assert_eq!(one.context, two.context);
    }

    #[test]
    fn routes_and_call_keys_split() {
        assert_eq!(
            split_route("ollama:qwen3:4b"),
            ("ollama".into(), Some("qwen3:4b".into()))
        );
        assert_eq!(split_route("weird"), ("weird".into(), None));
        assert_eq!(call_key_parts("12:2:1:m"), Some(("12".into(), 2)));
        assert_eq!(call_key_parts(""), None);
    }
}
