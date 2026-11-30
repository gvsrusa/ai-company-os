//! Structural contract comparisons use a shared budget across all operations.
pub mod events;
pub mod openapi;
use crate::document::{self, map_entries};
use aicos_js_json::stringify::{canonical, ordinary};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Copy, Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Info,
    PotentiallyBreaking,
    Unknown,
    Breaking,
}

#[derive(Clone, Debug, Serialize)]
pub struct Finding {
    pub severity: Severity,
    pub rule: &'static str,
    pub location: String,
    pub message: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub compatibility: &'static str,
    pub findings: Vec<Finding>,
    pub rules_version: &'static str,
}

type Pair = (String, String);
type Docs<'a> = [&'a Value; 2];
type Nodes<'a> = [Option<&'a Value>; 2];
#[derive(Default)]
struct Analysis {
    steps: usize,
    depth_exceeded: bool,
    visits: HashMap<(&'static str, Pair), Option<(Severity, String)>>,
    equal: HashMap<Pair, bool>,
    in_progress: HashSet<Pair>,
    provisional: Vec<Pair>,
    findings: Vec<Finding>,
}

fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        v => ordinary(v),
    }
}

fn identity(v: Option<&Value>) -> String {
    match v {
        Some(v) if v.is_object() || v.is_array() => format!("{:p}", v),
        Some(v) => format!("v{}", js_string(v)),
        None => "vundefined".into(),
    }
}

fn resolved<'a>(docs: Docs<'a>, nodes: Nodes<'a>) -> Nodes<'a> {
    [
        nodes[0].and_then(|n| document::resolve(docs[0], n)),
        nodes[1].and_then(|n| document::resolve(docs[1], n)),
    ]
}
fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}
fn type_of(schema: &Value) -> Option<String> {
    match schema.get("type")? {
        Value::String(s) => Some(s.clone()),
        Value::Array(values) => {
            let mut types: Vec<_> = values.iter().map(js_string).collect();
            types.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Some(types.join("|"))
        }
        _ => None,
    }
}
fn values_not_in<'a>(a: &[Value], b: &'a [Value]) -> Vec<&'a Value> {
    let existing: HashSet<_> = a.iter().map(canonical).collect();
    b.iter()
        .filter(|v| !existing.contains(&canonical(v)))
        .collect()
}

const MAX_STEPS: usize = 10_000;
const MAX_DEPTH: usize = 32;
const MAX_FINDINGS: usize = 1000;
impl Analysis {
    fn step(&mut self, cost: usize) -> bool {
        self.steps = self.steps.saturating_add(cost);
        self.steps <= MAX_STEPS
    }
    fn collection(&mut self, len: usize) {
        self.step(len.div_ceil(50));
    }
    fn add(
        &mut self,
        severity: Severity,
        rule: &'static str,
        location: &str,
        message: impl Into<String>,
    ) {
        self.findings.push(Finding {
            severity,
            rule,
            location: location.into(),
            message: message.into(),
        });
    }
    fn depth(&mut self, loc: &str) {
        self.add(
            Severity::Unknown,
            "analysis-depth-exceeded",
            loc,
            "The schema is nested deeper than 32 levels; deeper changes were not analysed.",
        );
    }
    fn same(&mut self, docs: Docs, nodes: Nodes, depth: usize) -> bool {
        if !self.step(1) {
            return false;
        }
        if depth > MAX_DEPTH {
            self.depth_exceeded = true;
            return false;
        }
        let [x, y] = resolved(docs, nodes);
        let (Some(a), Some(b)) = (x, y) else {
            return x == y;
        };
        if !(a.is_object() || a.is_array()) || !(b.is_object() || b.is_array()) {
            return if a.is_number() && b.is_number() {
                a.as_f64() == b.as_f64()
            } else {
                a == b
            };
        }
        let pair = (identity(x), identity(y));
        if self.in_progress.contains(&pair) {
            return true;
        }
        if let Some(v) = self.equal.get(&pair) {
            return *v;
        }
        self.in_progress.insert(pair.clone());
        let equal = match (a, b) {
            (Value::Array(a), Value::Array(b)) => {
                a.len() == b.len()
                    && a.iter()
                        .zip(b)
                        .all(|(x, y)| self.same(docs, [Some(x), Some(y)], depth + 1))
            }
            (Value::Object(a), Value::Object(b)) => {
                let mut keys = a.keys().collect::<Vec<_>>();
                keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                a.len() == b.len()
                    && keys.iter().all(|k| b.contains_key(*k))
                    && keys
                        .into_iter()
                        .all(|k| self.same(docs, [a.get(k), b.get(k)], depth + 1))
            }
            _ => false,
        };
        self.in_progress.remove(&pair);
        if !equal {
            self.equal.insert(pair, false);
            if self.in_progress.is_empty() {
                self.provisional.clear();
            }
        } else if self.in_progress.is_empty() {
            self.equal
                .extend(self.provisional.drain(..).map(|k| (k, true)));
            self.equal.insert(pair, true);
        } else {
            self.provisional.push(pair);
        }
        equal
    }

    fn compare<'a>(
        &mut self,
        mode: &'static str,
        docs: Docs<'a>,
        nodes: Nodes<'a>,
        loc: &str,
        depth: usize,
        body: fn(&mut Analysis, Docs<'a>, Nodes<'a>, &str, usize),
    ) {
        if !self.step(1) {
            return;
        }
        if depth > MAX_DEPTH {
            self.depth(loc);
            return;
        }
        let nodes = resolved(docs, nodes);
        let key = (mode, (identity(nodes[0]), identity(nodes[1])));
        if let Some(previous) = self.visits.get(&key) {
            if let Some((worst, at)) = previous
                && *worst != Severity::Info
            {
                self.add(
                    *worst,
                    "same-change-as",
                    loc,
                    format!("The same schema change as at {at} applies here."),
                );
            }
            return;
        }
        self.visits.insert(key.clone(), None);
        let start = self.findings.len();
        body(self, docs, nodes, loc, depth);
        let worst = self.findings[start..]
            .iter()
            .map(|f| f.severity)
            .max()
            .unwrap_or(Severity::Info);
        self.visits.insert(key, Some((worst, loc.into())));
    }

    fn report(mut self, version: &'static str) -> Report {
        if self.depth_exceeded
            && !self
                .findings
                .iter()
                .any(|f| f.rule == "analysis-depth-exceeded")
        {
            self.depth("#");
        }
        if self.steps > MAX_STEPS {
            self.add(Severity::Unknown,"analysis-budget-exceeded","#","The contracts needed more than 10000 schema comparisons; the remaining changes were not analysed.");
        }
        let compatibility = match self
            .findings
            .iter()
            .map(|f| f.severity)
            .max()
            .unwrap_or(Severity::Info)
        {
            Severity::Breaking => "breaking",
            Severity::Unknown => "unknown",
            Severity::PotentiallyBreaking => "potentially_breaking",
            Severity::Info => "compatible",
        };
        if self.findings.len() > MAX_FINDINGS {
            let total = self.findings.len();
            let mut indexed = self.findings.into_iter().enumerate().collect::<Vec<_>>();
            indexed.sort_by(|a, b| {
                let rank = |f: &Finding| (f.rule.starts_with("analysis-"), f.severity);
                rank(&b.1).cmp(&rank(&a.1))
            });
            indexed.truncate(MAX_FINDINGS - 1);
            indexed.sort_by_key(|(i, _)| *i);
            self.findings = indexed.into_iter().map(|(_, f)| f).collect();
            self.add(
                Severity::Info,
                "findings-truncated",
                "#",
                format!(
                    "{} further findings were not listed (at most {MAX_FINDINGS}).",
                    total - self.findings.len()
                ),
            );
        }
        Report {
            compatibility,
            findings: self.findings,
            rules_version: version,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn caps_findings_after_computing_the_verdict_and_keeps_analysis_limits() {
        let mut c = Analysis::default();
        for i in 0..1500 {
            c.add(
                Severity::Breaking,
                "property-removed",
                &format!("#/p{i}"),
                format!("p{i} removed"),
            );
        }
        c.depth("#/deep");
        c.steps = MAX_STEPS + 1;
        let report = c.report("rules");
        let out = &report.findings;
        assert_eq!(report.compatibility, "breaking");
        assert_eq!(out.len(), MAX_FINDINGS);
        assert_eq!(out[0].location, "#/p0");
        assert_eq!(out[MAX_FINDINGS - 3].rule, "analysis-depth-exceeded");
        assert_eq!(out[MAX_FINDINGS - 2].rule, "analysis-budget-exceeded");
        assert_eq!(out[MAX_FINDINGS - 1].rule, "findings-truncated");
        assert!(
            out[MAX_FINDINGS - 1]
                .message
                .contains("503 further findings")
        );
        assert_eq!(
            out.iter()
                .filter(|f| f.severity == Severity::Breaking)
                .count(),
            MAX_FINDINGS - 3
        );
    }

    #[test]
    fn preserves_short_reports() {
        let mut c = Analysis::default();
        c.add(
            Severity::Info,
            "operation-added",
            "GET /orders",
            "Operation GET /orders was added.",
        );
        let report = c.report("rules");
        assert_eq!(report.compatibility, "compatible");
        assert_eq!(report.findings.len(), 1);
        assert_eq!(report.findings[0].location, "GET /orders");
        assert_eq!(
            report.findings[0].message,
            "Operation GET /orders was added."
        );
    }
}
