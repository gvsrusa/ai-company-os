use super::*;

pub(super) const CAUSES: &[&str] = &[
    "incompleteAnswer",
    "repeatedRefusal",
    "tokenLimit",
    "jobTooLarge",
    "repeatedRead",
    "repositoryChangeMissing",
    "publicationWithheld",
    "unavailable",
];
pub(super) const RESULTS: &[&str] = &[
    "passed",
    "failed",
    "no_tests",
    "all_skipped",
    "unreadable_report",
    "missing_dependencies",
    "timed_out",
    "unsupported_runner",
    "none",
];

fn text(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .map(|s| String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>()))
}
pub(super) fn details(row: &PgRow, run: &mut Value) -> Result<(), Problem> {
    let d: Value = serde_json::from_str(row.try_get("detail")?).map_err(|_| Problem::Internal)?;
    let place = |seq: &Value| seq.as_i64().and_then(|n| d["places"].get(n.to_string()));
    let cite = |seq: &Value| json!({"seq":seq,"place":place(seq)});
    if let Some(cause) = d["cause"].as_str() {
        let cited = d["seqs"]
            .as_array()
            .ok_or(Problem::Internal)?
            .iter()
            .map(cite)
            .collect::<Vec<_>>();
        let refusal = d["refusal"].as_object().map(|o| {
            json!({"tool":o.get("tool").and_then(Value::as_str),
            "code":o.get("code").and_then(Value::as_str),"cited":cited})
        });
        let read = d["read"]
            .as_object()
            .map(|_| json!({"path":text(&d["read"]["path"],1024),"cited":cited}));
        let mut stop =
            json!({"cause":cause,"terminal":place(&d["terminal"]),"refusal":refusal,"read":read});
        if matches!(cause, "repositoryChangeMissing" | "publicationWithheld")
            && d["decided"].is_number()
        {
            let missing = cause == "repositoryChangeMissing";
            let paths = d["paths"]
                .as_f64()
                .filter(|n| n.fract() == 0.0 && (0.0..=i32::MAX as f64).contains(n));
            stop["publication"] = json!({"decided":cite(&d["decided"]),"baseSha":if missing{text(&d["base"],64)}else{None},
                "paths":if missing{paths}else{None},
                "testResult":d["outcome"].as_str().filter(|v|!missing && *v!="none" && RESULTS.contains(v)),
                "revision":if missing{None}else{text(&d["revision"],200)}});
        }
        run["stoppedBecause"] = stop;
    }
    run["finalTest"] =
        json!({"result":d["test"],"report":place(&d["report"]),"revision":d["testRevision"]});
    Ok(())
}
