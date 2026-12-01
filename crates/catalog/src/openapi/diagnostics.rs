//! Translate structural failures of the pinned schemas to the catalog's public error format.
use super::{
    frame::{Source, pointer},
    map_entries, security,
};
use jsonschema::{
    Validator,
    error::{TypeKind, ValidationError, ValidationErrorKind as Kind},
};
use serde_json::Value;
use std::collections::HashSet;

struct Issue {
    kind: String,
    order: Vec<usize>,
    path: String,
    location: String,
    text: String,
    label: String,
    header: String,
    key: bool,
    range: bool,
}
impl Issue {
    fn new(path: &str, kind: &str, text: String) -> Self {
        Self {
            kind: kind.to_owned(),
            order: Vec::new(),
            path: path.to_owned(),
            location: path.to_owned(),
            header: format!("{} {text}", kind.to_ascii_uppercase()),
            label: format!("{kind} {text}"),
            text,
            key: false,
            range: false,
        }
    }
}

fn distance(a: &str, b: &str) -> usize {
    let b = b.encode_utf16().collect::<Vec<_>>();
    let mut previous = (0..=b.len()).collect::<Vec<_>>();
    for (i, x) in a.encode_utf16().enumerate() {
        let mut left = i + 1;
        let mut diag = previous[0];
        previous[0] = left;
        for (j, &y) in b.iter().enumerate() {
            let old = previous[j + 1];
            left = (left + 1).min(old + 1).min(diag + usize::from(x != y));
            previous[j + 1] = left;
            diag = old;
        }
    }
    *previous.last().unwrap()
}
fn gather(
    e: &ValidationError<'_>,
    doc: &Value,
    schema: &Value,
    out: &mut Vec<Issue>,
    property: Option<&str>,
) {
    let at = out.len();
    collect(e, doc, schema, out, property);
    let (order, rule) = super::diagnostic_order::order(schema, doc, e);
    for i in &mut out[at..] {
        if i.order.is_empty() {
            i.order = order.clone();
            if matches!(
                e.kind(),
                Kind::Type {
                    kind: TypeKind::Multiple(_)
                }
            ) && let Some(types) = rule.as_array()
            {
                i.text = format!(
                    "must be {}",
                    types
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                );
                i.header = format!("TYPE {}", i.text);
                i.label = format!("type {}", i.text);
            }
        }
    }
}
fn collect(
    e: &ValidationError<'_>,
    doc: &Value,
    schema: &Value,
    out: &mut Vec<Issue>,
    property: Option<&str>,
) {
    let path = e.instance_path().as_str();
    let kind = e.kind();
    let text = match kind {
        Kind::AnyOf { context }
        | Kind::OneOfNotValid { context }
        | Kind::OneOfMultipleValid { context } => {
            for branch in context {
                for err in branch {
                    gather(err, doc, schema, out, None);
                }
            }
            if matches!(kind, Kind::AnyOf { .. }) {
                "must match a schema in anyOf".into()
            } else {
                "must match exactly one schema in oneOf".into()
            }
        }
        Kind::AdditionalProperties { unexpected } | Kind::UnevaluatedProperties { unexpected } => {
            let additional = matches!(kind, Kind::AdditionalProperties { .. });
            let label = if additional {
                "additional"
            } else {
                "unevaluated"
            };
            // JSON Schema groups unknown properties; the HTTP parser reports them in object order.
            let entries = map_entries(doc.pointer(path));
            for (k, _) in entries.into_iter().filter(|(k, _)| unexpected.contains(k)) {
                let mut i = Issue::new(
                    path,
                    kind.keyword(),
                    format!("must NOT have {label} properties"),
                );
                i.header = format!("{} PROPERTY {}", label.to_uppercase(), i.text);
                i.location = pointer(path, k);
                i.key = true;
                i.range = true;
                i.label = format!("{k} is not expected to be here!");
                out.push(i);
            }
            return;
        }
        Kind::PropertyNames { error } => {
            gather(error, doc, schema, out, error.instance().as_str());
            "property name must be valid".into()
        }
        Kind::Enum { options } => {
            let opts = options
                .as_array()
                .into_iter()
                .flatten()
                .map(security::js_string)
                .collect::<Vec<_>>();
            let mut issue = Issue::new(
                path,
                "enum",
                "must be equal to one of the allowed values".into(),
            );
            issue.header.push_str(&format!("\n({})", opts.join(", ")));
            issue.range = true;
            let val = doc.pointer(path).unwrap_or(&Value::Null);
            let best = if super::spec::truthy(val) {
                let value = security::js_string(val);
                opts.iter()
                    .map(|s| (s, distance(s, &value)))
                    .min_by_key(|(_, n)| *n)
                    .filter(|(s, n)| opts.len() == 1 || *n < s.encode_utf16().count())
                    .map(|(s, _)| s)
            } else {
                None
            };
            issue.label = best.map_or_else(
                || "Unexpected value, should be equal to one of the allowed values".into(),
                |s| format!("Did you mean {s} here?"),
            );
            out.push(issue);
            return;
        }
        Kind::Required { property } => {
            let prop = property.as_str().unwrap_or_default();
            let mut issue = Issue::new(
                path,
                "required",
                format!("must have required property '{prop}'"),
            );
            issue.label = format!("{prop} is missing here!");
            out.push(issue);
            return;
        }
        Kind::Type {
            kind: TypeKind::Single(t),
        } => format!("must be {t}"),
        Kind::Type {
            kind: TypeKind::Multiple(types),
        } => format!(
            "must be {}",
            types
                .iter()
                .map(|t| t.to_string())
                .collect::<Vec<_>>()
                .join(",")
        ),
        Kind::Constant { .. } => "must be equal to constant".into(),
        Kind::Pattern { pattern } => {
            let mut issue =
                Issue::new(path, "pattern", format!("must match pattern \"{pattern}\""));
            issue.header = format!("PROPERTY {}", issue.text);
            issue.label = format!("must match pattern {pattern}");
            issue.key = true;
            issue.range = true;
            if let Some(prop) = property {
                issue.location = pointer(path, prop);
            }
            out.push(issue);
            return;
        }
        Kind::MinProperties { limit } => format!("must NOT have fewer than {limit} properties"),
        Kind::MaxProperties { limit } => format!("must NOT have more than {limit} properties"),
        Kind::MinItems { limit } => format!("must NOT have fewer than {limit} items"),
        Kind::MaxItems { limit } => format!("must NOT have more than {limit} items"),
        Kind::Minimum { limit } => format!("must be >= {limit}"),
        Kind::ExclusiveMinimum { limit } => format!("must be > {limit}"),
        Kind::UniqueItems => {
            let arr = doc.pointer(path).and_then(Value::as_array);
            let pair = arr
                .and_then(|a| {
                    (1..a.len())
                        .rev()
                        .find_map(|j| (0..j).rev().find(|&i| a[i] == a[j]).map(|i| (i, j)))
                })
                .unwrap_or((0, 1));
            format!(
                "must NOT have duplicate items (items ## {} and {} are identical)",
                pair.1, pair.0
            )
        }
        Kind::Not { .. } => "must NOT be valid".into(),
        _ => e.to_string(),
    };
    out.push(Issue::new(path, kind.keyword(), text));
}
pub(super) fn errors(doc: &Value, schema: &Value, validator: &Validator) -> Vec<String> {
    let mut all = vec![];
    for e in validator.iter_errors(doc) {
        gather(&e, doc, schema, &mut all, None);
    }
    all.sort_by(|a, b| a.order.cmp(&b.order));
    let mut covered = HashSet::new();
    let mut selected = vec![];
    for issue in &all {
        if issue.text == "must have required property '$ref'"
            || issue.kind == "oneOf"
            || covered.contains(issue.path.as_str())
        {
            continue;
        }
        let mut at = issue.path.as_str();
        loop {
            covered.insert(at);
            if let Some((p, _)) = at.rsplit_once('/') {
                at = p;
            } else {
                break;
            }
        }
        selected.push(issue);
    }
    if selected.is_empty() {
        selected = all.iter().collect();
    }
    let mut n = 0;
    while n < selected.len() {
        let issue = selected[n];
        if issue.kind == "enum"
            && let Some((parent, key)) = issue.path.rsplit_once('/')
            && selected.iter().any(|other| {
                other
                    .path
                    .strip_prefix(parent)
                    .and_then(|rest| rest.strip_prefix('/'))
                    .is_some_and(|rest| rest.split('/').next() != Some(key))
            })
        {
            selected.remove(n);
        } else {
            n += 1;
        }
    }
    let roots = selected
        .iter()
        .filter(|i| i.kind == "required")
        .map(|i| i.path.as_str())
        .collect::<HashSet<_>>();
    selected.retain(|i| {
        !roots
            .iter()
            .any(|p| i.path.strip_prefix(*p).is_some_and(|s| s.starts_with('/')))
    });
    if aicos_js_json::stringify::ordinary(doc)
        .encode_utf16()
        .count()
        >= 5_000_000
    {
        return selected
            .iter()
            .take(20)
            .map(|i| {
                let path = if i.path.is_empty() { "/" } else { &i.path };
                let suffix = if matches!(
                    i.kind.as_str(),
                    "additionalProperties" | "unevaluatedProperties"
                ) {
                    format!(
                        " ({})",
                        i.label.split(" is not expected").next().unwrap_or_default()
                    )
                } else {
                    String::new()
                };
                format!("{path} {}{suffix}", i.text)
            })
            .collect();
    }
    selected.truncate(20);
    let source = Source::new(doc, &selected.iter().map(|i| i.location.as_str()).collect());
    let mut messages = vec![];
    for issue in selected {
        match source.frame(&issue.location, issue.key, issue.range, &issue.label) {
            Ok(frame) => messages.push(format!("{}\n\n{frame}", issue.header)),
            Err(error) => return vec![error],
        }
    }
    messages
}
