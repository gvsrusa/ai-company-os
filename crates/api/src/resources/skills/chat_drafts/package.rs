//! Pure parts of a chat draft: redaction of selected message text, the instructions seeded from
//! it, normalized package paths, the candidate package and its per-file diff against the base.
use super::super::versions::manifest::{self, Package};
use crate::http::Problem;
use crate::resources::input;
use crate::tenants::issue;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const MESSAGES_MAX: usize = 20;
pub(super) const REDACTIONS_MAX: usize = 20;
pub(super) const REDACTED: &str = "[redacted]";

/// One redaction: a half-open range of UTF-16 code units (the browser's string indices).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Range {
    pub start: usize,
    pub end: usize,
}

/// Strict `[{start,end}]`: sorted, non-overlapping, non-empty ranges (at most 20).
pub(super) fn ranges(v: Option<&Value>, path: &str, errors: &mut Vec<Value>) -> Vec<Range> {
    let Some(items) = v.and_then(Value::as_array) else {
        errors.push(issue(path, "Invalid input: expected array"));
        return vec![];
    };
    if items.len() > REDACTIONS_MAX {
        errors.push(issue(path, &format!("at most {REDACTIONS_MAX} redactions")));
        return vec![];
    }
    let mut out: Vec<Range> = vec![];
    for (i, item) in items.iter().enumerate() {
        let at = format!("{path}.{i}");
        let Some(o) = item.as_object() else {
            errors.push(issue(&at, "Invalid input: expected object"));
            continue;
        };
        input::check_keys(o, &["start", "end"], errors);
        let num = |k: &str| o.get(k).and_then(Value::as_u64).map(|n| n as usize);
        match (num("start"), num("end")) {
            (Some(start), Some(end)) if start < end => {
                if out.last().is_some_and(|r| r.end > start) {
                    errors.push(issue(&at, "ranges must be sorted and must not overlap"));
                }
                out.push(Range { start, end });
            }
            _ => errors.push(issue(
                &at,
                "must be {start,end} with 0 <= start < end (UTF-16 code units)",
            )),
        }
    }
    out
}

/// `text` with each range replaced by `[redacted]`, or why the ranges do not fit it.
pub(super) fn redact(text: &str, ranges: &[Range]) -> Result<String, &'static str> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(units.len());
    let mut at = 0;
    let boundary = |i: usize| i == units.len() || !(0xDC00..=0xDFFF).contains(&units[i]);
    for r in ranges {
        if r.end > units.len() {
            return Err("a redaction extends past the end of the message");
        }
        if !boundary(r.start) || !boundary(r.end) {
            return Err("a redaction splits a character");
        }
        out.extend_from_slice(&units[at..r.start]);
        out.extend(REDACTED.encode_utf16());
        at = r.end;
    }
    out.extend_from_slice(&units[at..]);
    String::from_utf16(&out).map_err(|_| "a redaction splits a character")
}

/// One selected passage, ready to seed the instructions file.
pub(super) struct Passage {
    pub sequence: i32,
    pub text: String,
}

fn quoted(passages: &[Passage]) -> String {
    passages
        .iter()
        .map(|p| {
            let body = p
                .text
                .lines()
                .map(|l| {
                    if l.is_empty() {
                        ">".to_owned()
                    } else {
                        format!("> {l}")
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            format!("Message {}:\n\n{body}", p.sequence)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The draft's starting files. A new skill gets one `SKILL.md` holding the selected, redacted
/// passages; a revision starts from the base files with them appended to its instructions file.
pub(super) fn seed(
    name: &str,
    base: Option<&[(String, String, String)]>,
    passages: &[Passage],
) -> Vec<(String, String, String)> {
    let section = format!(
        "## From conversation\n\nEdit these selected passages into instructions before you submit.\n\n{}\n",
        quoted(passages)
    );
    match base {
        None => vec![(
            "SKILL.md".to_owned(),
            "instructions".to_owned(),
            format!("# {name}\n\n{section}"),
        )],
        Some(files) => files
            .iter()
            .map(|(p, k, c)| {
                if k == "instructions" {
                    let sep = if c.ends_with('\n') { "\n" } else { "\n\n" };
                    (p.clone(), k.clone(), format!("{c}{sep}{section}"))
                } else {
                    (p.clone(), k.clone(), c.clone())
                }
            })
            .collect(),
    }
}

/// A package path as given, normalized: a leading `./` is removed; absolute paths, `\`, empty,
/// `.` or `..` segments and anything the manifest verifier would refuse are rejected.
pub(super) fn normal_path(raw: &str) -> Result<String, &'static str> {
    let mut p = raw;
    while let Some(rest) = p.strip_prefix("./") {
        p = rest;
    }
    if p.is_empty() || p.starts_with('/') || p.contains('\\') || p.contains("//") {
        return Err("must be a relative path inside the package");
    }
    if p.split('/').any(|s| s == "." || s == ".." || s.is_empty()) {
        return Err("must not contain empty, . or .. segments");
    }
    if p.split('/').count() > 5
        || !p.split('/').all(|s| {
            s.len() <= 100
                && s.bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return Err("must be up to 5 segments of letters, digits, '.', '_', '-'");
    }
    Ok(p.to_owned())
}

/// Strict `files: [{path, kind, content}]` (1..=16, one instructions file, distinct paths).
pub(super) fn files(
    v: Option<&Value>,
    errors: &mut Vec<Value>,
) -> Option<Vec<(String, String, String)>> {
    let Some(items) = v.and_then(Value::as_array) else {
        errors.push(issue("files", "Invalid input: expected array"));
        return None;
    };
    if items.is_empty() || items.len() > manifest::FILES_MAX {
        errors.push(issue(
            "files",
            &format!("must list 1 to {} files", manifest::FILES_MAX),
        ));
        return None;
    }
    let mut out: Vec<(String, String, String)> = vec![];
    for (i, f) in items.iter().enumerate() {
        let at = format!("files.{i}");
        let Some(o) = f.as_object() else {
            errors.push(issue(&at, "Invalid input: expected object"));
            continue;
        };
        input::check_keys(o, &["path", "kind", "content"], errors);
        let path = match o.get("path").and_then(Value::as_str).map(normal_path) {
            Some(Ok(p)) => p,
            Some(Err(m)) => {
                errors.push(issue(&format!("{at}.path"), m));
                continue;
            }
            None => {
                errors.push(issue(
                    &format!("{at}.path"),
                    "Invalid input: expected string",
                ));
                continue;
            }
        };
        let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
        if !matches!(kind, "instructions" | "data") {
            errors.push(issue(
                &format!("{at}.kind"),
                "Invalid option: expected one of \"instructions\"|\"data\"",
            ));
        }
        let Some(content) = o.get("content").and_then(Value::as_str) else {
            errors.push(issue(
                &format!("{at}.content"),
                "Invalid input: expected string",
            ));
            continue;
        };
        if out.iter().any(|(p, _, _)| p.eq_ignore_ascii_case(&path)) {
            errors.push(issue(&format!("{at}.path"), "listed twice"));
        }
        out.push((path, kind.to_owned(), content.to_owned()));
    }
    if out.iter().filter(|(_, k, _)| k == "instructions").count() != 1 {
        errors.push(issue(
            "files",
            "a package has exactly one instructions file",
        ));
    }
    Some(out)
}

pub(super) fn files_json(files: &[(String, String, String)]) -> Value {
    json!(
        files
            .iter()
            .map(|(p, k, c)| json!({"path": p, "kind": k, "content": c}))
            .collect::<Vec<_>>()
    )
}

pub(super) fn files_from(v: &Value) -> Vec<(String, String, String)> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|f| {
            let s = |k: &str| f[k].as_str().unwrap_or("").to_owned();
            (s("path"), s("kind"), s("content"))
        })
        .collect()
}

/// The manifest fields a draft carries besides its files.
pub(super) struct Meta<'a> {
    pub key: &'a str,
    pub name: &'a str,
    pub version: &'a str,
    pub description: &'a str,
    pub publisher: &'a str,
    pub tools: &'a [String],
    pub inputs: &'a Value,
    pub outputs: &'a Value,
}

/// The candidate package, verified exactly as a pasted company package would be.
pub(super) fn candidate(m: &Meta, files: &[(String, String, String)]) -> Result<Package, Problem> {
    let refs: Vec<(&str, &str, &str)> = files
        .iter()
        .map(|(p, k, c)| (p.as_str(), k.as_str(), c.as_str()))
        .collect();
    let manifest = json!({
        "schema": manifest::SCHEMA, "key": m.key, "name": m.name, "version": m.version,
        "description": m.description,
        "publisher": {"kind": "company", "name": m.publisher},
        "source": {"kind": "company", "ref": Value::Null},
        "requiredTools": m.tools,
        "inputs": if m.inputs.is_array() { m.inputs.clone() } else { json!([]) },
        "outputs": if m.outputs.is_array() { m.outputs.clone() } else { json!([]) },
        "compatibility": {"runtime": manifest::RUNTIME},
        "files": manifest::manifest_files(&refs),
    });
    let package = json!({
        "manifest": manifest,
        "files": files.iter().map(|(p, _, c)| json!({"path": p, "content": c})).collect::<Vec<_>>(),
    });
    manifest::parse(Some(&package), "company")
}

/// Per-file changes from the base files (none for a new skill) to the draft's files, sorted by
/// path: `added`, `changed`, `removed` or `unchanged`, with both texts.
pub(super) fn changes(
    base: Option<&[(String, String, String)]>,
    files: &[(String, String, String)],
) -> Value {
    let mut all: BTreeMap<&str, (Option<(&str, &str)>, Option<(&str, &str)>)> = BTreeMap::new();
    for (p, k, c) in base.unwrap_or(&[]) {
        all.entry(p).or_default().0 = Some((k, c));
    }
    for (p, k, c) in files {
        all.entry(p).or_default().1 = Some((k, c));
    }
    json!(
        all.into_iter()
            .map(|(path, (old, new))| {
                let change = match (old, new) {
                    (None, _) => "added",
                    (_, None) => "removed",
                    (Some(a), Some(b)) if a == b => "unchanged",
                    _ => "changed",
                };
                json!({
                    "path": path, "change": change,
                    "kind": new.or(old).map(|(k, _)| k),
                    "baseContent": old.map(|(_, c)| c),
                    "content": new.map(|(_, c)| c),
                })
            })
            .collect::<Vec<_>>()
    )
}

/// The digest an author reviewed for a selection: session, mode, key, base and every message's
/// content digest and redactions, in order.
pub(super) fn selection_digest(
    session: &str,
    mode: &str,
    key: &str,
    base: Option<(&str, &str)>,
    sources: &[(String, String, Vec<Range>)],
) -> String {
    manifest::package_digest(&json!({
        "sessionId": session, "mode": mode, "key": key,
        "base": base.map(|(id, d)| json!({"versionId": id, "packageDigest": d})),
        "messages": sources.iter().map(|(id, digest, r)| json!({
            "messageId": id, "contentDigest": digest, "redactions": ranges_json(r),
        })).collect::<Vec<_>>(),
    }))
}

pub(super) fn ranges_json(r: &[Range]) -> Value {
    json!(
        r.iter()
            .map(|r| json!({"start": r.start, "end": r.end}))
            .collect::<Vec<_>>()
    )
}

pub(super) fn ranges_from(v: &Value) -> Vec<Range> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            Some(Range {
                start: r["start"].as_u64()? as usize,
                end: r["end"].as_u64()? as usize,
            })
        })
        .collect()
}

/// The next patch version of `v` (1.2.3 → 1.2.4).
pub(super) fn bump(v: &str) -> String {
    let parts: Vec<u64> = v.split('.').filter_map(|s| s.parse().ok()).collect();
    match parts[..] {
        [a, b, c] if c < 999_999 => format!("{a}.{b}.{}", c + 1),
        [a, b, _] if b < 999_999 => format!("{a}.{}.0", b + 1),
        _ => "1.0.0".to_owned(),
    }
}

/// The issues of a candidate that does not verify yet, for the editor (the draft is still saved).
pub(super) fn problems(e: &Problem) -> Value {
    match e {
        Problem::ValidationDetail(_, issues) | Problem::InvalidInput(_, issues) => issues.clone(),
        other => json!([{"path": "files", "message": other.description().2}]),
    }
}

/// MAJOR.MINOR.PATCH, each 0 or up to six digits without a leading zero.
pub(super) fn valid_version(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 6
                && p.bytes().all(|b| b.is_ascii_digit())
                && (p.len() == 1 || !p.starts_with('0'))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(start: usize, end: usize) -> Range {
        Range { start, end }
    }

    #[test]
    fn redaction_replaces_utf16_ranges_and_refuses_split_characters() {
        assert_eq!(
            redact("token sk-123 here", &[r(6, 12)]).unwrap(),
            "token [redacted] here"
        );
        // "é😀x": é is one unit, 😀 two.
        let s = "é😀x";
        assert_eq!(redact(s, &[r(1, 3)]).unwrap(), "é[redacted]x");
        assert!(redact(s, &[r(2, 3)]).is_err());
        assert!(redact(s, &[r(0, 9)]).is_err());
        assert_eq!(redact("abc", &[]).unwrap(), "abc");
    }

    #[test]
    fn ranges_are_strict() {
        let mut e = vec![];
        let got = ranges(
            Some(&json!([{"start":0,"end":2},{"start":4,"end":5}])),
            "r",
            &mut e,
        );
        assert!(e.is_empty());
        assert_eq!(got, vec![r(0, 2), r(4, 5)]);
        for bad in [
            json!([{"start":2,"end":2}]),
            json!([{"start":0,"end":3},{"start":2,"end":4}]),
            json!([{"start":0,"end":1,"x":1}]),
            json!([{"start":-1,"end":1}]),
            json!("x"),
        ] {
            let mut e = vec![];
            ranges(Some(&bad), "r", &mut e);
            assert!(!e.is_empty(), "{bad}");
        }
    }

    #[test]
    fn unsafe_paths_are_refused_and_dot_prefixes_normalized() {
        assert_eq!(normal_path("./SKILL.md").unwrap(), "SKILL.md");
        assert_eq!(normal_path("data/a.csv").unwrap(), "data/a.csv");
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../b",
            "a\\b",
            "a//b",
            "a/./b",
            ".hidden",
            "a b",
            "a/b/c/d/e/f",
        ] {
            assert!(normal_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn seeded_files_hold_only_the_given_passages() {
        let p = [Passage {
            sequence: 3,
            text: "Use [redacted] then\n\nreply".into(),
        }];
        let new = seed("Triage", None, &p);
        assert_eq!(new.len(), 1);
        assert!(new[0].2.starts_with("# Triage\n\n## From conversation"));
        assert!(
            new[0]
                .2
                .contains("Message 3:\n\n> Use [redacted] then\n>\n> reply")
        );
        let base = vec![
            ("SKILL.md".into(), "instructions".into(), "Old".into()),
            ("d.csv".into(), "data".into(), "a,b\n".into()),
        ];
        let rev = seed("Triage", Some(&base), &p);
        assert!(rev[0].2.starts_with("Old\n\n## From conversation"));
        assert_eq!(rev[1], base[1]);
    }

    #[test]
    fn candidates_verify_and_diff_per_file() {
        let files = vec![(
            "SKILL.md".to_owned(),
            "instructions".to_owned(),
            "Do it.".to_owned(),
        )];
        let m = Meta {
            key: "triage-notes",
            name: "Triage",
            version: "1.0.0",
            description: "d",
            publisher: "Acme",
            tools: &[],
            inputs: &Value::Null,
            outputs: &Value::Null,
        };
        let a = candidate(&m, &files).ok().expect("valid");
        let b = candidate(&m, &files).ok().expect("valid");
        assert_eq!(a.digest, b.digest);
        let base = vec![
            (
                "SKILL.md".to_owned(),
                "instructions".to_owned(),
                "Old".to_owned(),
            ),
            ("gone.md".to_owned(), "data".to_owned(), "x".to_owned()),
        ];
        let c = changes(Some(&base), &files);
        assert_eq!(c[0]["path"], "SKILL.md");
        assert_eq!(c[0]["change"], "changed");
        assert_eq!(c[1]["change"], "removed");
        assert_eq!(changes(None, &files)[0]["change"], "added");
        // Two instructions files fail verification.
        let two = vec![
            files[0].clone(),
            ("b.md".into(), "instructions".into(), "x".into()),
        ];
        assert!(candidate(&m, &two).is_err());
    }

    #[test]
    fn versions_bump_and_selection_digests_bind_redactions() {
        assert_eq!(bump("1.2.3"), "1.2.4");
        let one = selection_digest("s", "new", "k", None, &[("m".into(), "d".into(), vec![])]);
        let two = selection_digest(
            "s",
            "new",
            "k",
            None,
            &[("m".into(), "d".into(), vec![r(0, 1)])],
        );
        assert_ne!(one, two);
    }
}
