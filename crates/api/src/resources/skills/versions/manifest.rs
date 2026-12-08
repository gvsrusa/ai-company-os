//! The bounded skill package format `aicos.skill/v1` (ADR-0223 §2) and its digest. One format
//! carries built-in, company-authored and reviewed third-party content. A package holds reviewed
//! instructions and data only; an executable entry needs a separately qualified worker path and is
//! refused here.
use crate::{
    http::Problem,
    resources::{blueprints, input},
    tenants::{issue, type_name},
};
use axum::http::StatusCode;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

pub(crate) const SCHEMA: &str = "aicos.skill/v1";
pub(crate) const RUNTIME: &str = "aicos-agent-runtime/1";
pub(crate) const FILES_MAX: usize = 16;
pub(crate) const FILE_BYTES_MAX: usize = 32 * 1024;
pub(crate) const PACKAGE_BYTES_MAX: usize = 64 * 1024;
pub(crate) const TOOLS_MAX: usize = 30;
pub(crate) const PARAMS_MAX: usize = 20;
pub(crate) const SOURCES: [&str; 3] = ["builtin", "company", "thirdParty"];

static KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{1,62}$").unwrap());
static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$").unwrap()
});
static PARAM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z][A-Za-z0-9_]{0,63}$").unwrap());
static PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,4}$")
        .unwrap()
});
static INTEGRATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:http:[a-z][a-z0-9-]{1,30}|mcp:[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.-]{1,64})$")
        .unwrap()
});

pub(crate) fn valid_key(s: &str) -> bool {
    KEY.is_match(s)
}

/// `sha256:<hex>` of bytes.
pub(crate) fn digest(bytes: &[u8]) -> String {
    format!(
        "sha256:{}",
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
    )
}

/// Canonical JSON: object keys sorted (by UTF-16 code units, as JavaScript sorts them), no
/// insignificant whitespace, strings escaped as `JSON.stringify` does for this bounded format.
pub(crate) fn canonical(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{}:{}", Value::String(k.clone()), canonical(&m[k])))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        other => other.to_string(),
    }
}

/// The package digest: the digest of the canonical manifest, which names every file's digest.
pub(crate) fn package_digest(manifest: &Value) -> String {
    digest(canonical(manifest).as_bytes())
}

fn text(
    obj: &Map<String, Value>,
    key: &str,
    path: &str,
    min: usize,
    max: usize,
    errors: &mut Vec<Value>,
) -> String {
    match obj.get(key) {
        Some(Value::String(s)) => {
            let n = s.encode_utf16().count();
            if n < min || n > max {
                errors.push(issue(path, &format!("must have {min} to {max} characters")));
            } else if s.trim_matches(input::js_whitespace) != s {
                errors.push(issue(path, "has no leading or trailing whitespace"));
            }
            s.clone()
        }
        other => {
            errors.push(issue(
                path,
                &format!(
                    "Invalid input: expected string, received {}",
                    type_name(other)
                ),
            ));
            String::new()
        }
    }
}

fn object<'a>(
    v: Option<&'a Value>,
    path: &str,
    keys: &[&str],
    errors: &mut Vec<Value>,
) -> Option<&'a Map<String, Value>> {
    let Some(o) = v.and_then(Value::as_object) else {
        errors.push(issue(
            path,
            &format!("Invalid input: expected object, received {}", type_name(v)),
        ));
        return None;
    };
    let extra: Vec<_> = o.keys().filter(|k| !keys.contains(&k.as_str())).collect();
    if !extra.is_empty() {
        errors.push(issue(
            path,
            &format!(
                "Unrecognized keys: {}",
                extra
                    .iter()
                    .map(|k| json!(k).to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
    }
    Some(o)
}

fn array<'a>(v: Option<&'a Value>, path: &str, max: usize, errors: &mut Vec<Value>) -> &'a [Value] {
    match v.and_then(Value::as_array) {
        Some(a) if a.len() <= max => a,
        Some(_) => {
            errors.push(issue(
                path,
                &format!("Too big: expected array to have <={max} items"),
            ));
            &[]
        }
        None => {
            errors.push(issue(
                path,
                &format!("Invalid input: expected array, received {}", type_name(v)),
            ));
            &[]
        }
    }
}

/// Whether a tool name is one a grant could name: a built-in tool, `http:<alias>` or
/// `mcp:<alias>:<tool>`. A skill only names what it needs; it never grants it.
pub(crate) fn valid_tool(s: &str) -> bool {
    blueprints::BUILTIN.contains(&s) || INTEGRATION.is_match(s)
}

/// A validated package: its manifest (as given), files and package digest.
#[derive(Debug, Clone)]
pub(crate) struct Package {
    pub manifest: Value,
    pub files: Vec<(String, String, String)>, // (path, kind, content)
    pub digest: String,
}

impl Package {
    pub(crate) fn key(&self) -> &str {
        self.manifest["key"].as_str().unwrap_or("")
    }
    pub(crate) fn version(&self) -> &str {
        self.manifest["version"].as_str().unwrap_or("")
    }
    pub(crate) fn name(&self) -> &str {
        self.manifest["name"].as_str().unwrap_or("")
    }
    pub(crate) fn publisher(&self) -> (&str, &str) {
        (
            self.manifest["publisher"]["kind"].as_str().unwrap_or(""),
            self.manifest["publisher"]["name"].as_str().unwrap_or(""),
        )
    }
    pub(crate) fn tools(&self) -> Vec<String> {
        strings(&self.manifest["requiredTools"])
    }
    #[cfg(test)]
    /// The import form (`SkillPackage`): the manifest and each file's text.
    pub(crate) fn import(&self) -> Value {
        json!({
            "manifest": self.manifest,
            "files": self.files.iter().map(|(p, _, c)| json!({"path":p,"content":c})).collect::<Vec<_>>(),
        })
    }
    /// The stored form: exactly the manifest and the files' text that were digested.
    pub(crate) fn stored(&self) -> Value {
        json!({
            "manifest": self.manifest,
            "files": self.files.iter().map(|(p, k, c)| json!({"path":p,"kind":k,"content":c})).collect::<Vec<_>>(),
        })
    }
}

pub(crate) fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn too_large(detail: String) -> Problem {
    Problem::Refused(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", detail)
}

/// The bytes do not match the digests the manifest declares: nothing is previewed or installed.
pub(crate) fn mismatch(detail: String) -> Problem {
    Problem::Refused(StatusCode::CONFLICT, "skill_digest_mismatch", detail)
}

/// Validates `{manifest, files}` for a package of `source`, then verifies every file's bytes
/// against the manifest's declared digest and size.
pub(crate) fn parse(package: Option<&Value>, source: &str) -> Result<Package, Problem> {
    let mut errors = Vec::new();
    let Some(pkg) = object(package, "package", &["manifest", "files"], &mut errors) else {
        return Err(input::invalid(errors));
    };
    let manifest = pkg.get("manifest");
    let m = object(
        manifest,
        "package.manifest",
        &[
            "schema",
            "key",
            "name",
            "version",
            "description",
            "publisher",
            "source",
            "requiredTools",
            "inputs",
            "outputs",
            "compatibility",
            "files",
        ],
        &mut errors,
    );
    let mut declared: BTreeMap<String, (String, String, i64)> = BTreeMap::new();
    if let Some(m) = m {
        let at = |k: &str| format!("package.manifest.{k}");
        if m.get("schema").and_then(Value::as_str) != Some(SCHEMA) {
            errors.push(issue(&at("schema"), &format!("must be \"{SCHEMA}\"")));
        }
        let key = text(m, "key", &at("key"), 2, 63, &mut errors);
        if !key.is_empty() && !valid_key(&key) {
            errors.push(issue(
                &at("key"),
                "must be 2-63 chars: lowercase letters, digits, hyphen; starting with a letter",
            ));
        }
        text(m, "name", &at("name"), 1, 120, &mut errors);
        let version = text(m, "version", &at("version"), 5, 20, &mut errors);
        if !version.is_empty() && !VERSION.is_match(&version) {
            errors.push(issue(
                &at("version"),
                "must be MAJOR.MINOR.PATCH, e.g. 1.2.0",
            ));
        }
        text(m, "description", &at("description"), 1, 1000, &mut errors);
        if let Some(p) = object(
            m.get("publisher"),
            &at("publisher"),
            &["kind", "name"],
            &mut errors,
        ) {
            let kind = p.get("kind").and_then(Value::as_str).unwrap_or("");
            let expected = match source {
                "builtin" => "platform",
                "company" => "company",
                _ => "thirdParty",
            };
            if kind != expected {
                errors.push(issue(
                    &at("publisher.kind"),
                    &format!("a {source} package is published by \"{expected}\""),
                ));
            }
            text(p, "name", &at("publisher.name"), 1, 120, &mut errors);
        }
        if let Some(s) = object(
            m.get("source"),
            &at("source"),
            &["kind", "ref"],
            &mut errors,
        ) {
            if s.get("kind").and_then(Value::as_str) != Some(source) {
                errors.push(issue(&at("source.kind"), &format!("must be \"{source}\"")));
            }
            match s.get("ref") {
                Some(Value::Null) if source != "thirdParty" => {}
                Some(Value::String(_)) => {
                    text(s, "ref", &at("source.ref"), 1, 500, &mut errors);
                }
                _ => errors.push(issue(
                    &at("source.ref"),
                    if source == "thirdParty" {
                        "a third-party package names where it came from"
                    } else {
                        "Invalid input: expected string or null"
                    },
                )),
            }
        }
        let tools = array(
            m.get("requiredTools"),
            &at("requiredTools"),
            TOOLS_MAX,
            &mut errors,
        );
        let mut seen = BTreeSet::new();
        for (i, t) in tools.iter().enumerate() {
            match t.as_str() {
                Some(s) if valid_tool(s) && seen.insert(s) => {}
                Some(s) if seen.contains(s) => errors.push(issue(
                    &format!("{}.{i}", at("requiredTools")),
                    "listed twice",
                )),
                _ => errors.push(issue(
                    &format!("{}.{i}", at("requiredTools")),
                    "must be a built-in tool, http:<alias> or mcp:<alias>:<tool>",
                )),
            }
        }
        for field in ["inputs", "outputs"] {
            let items = array(m.get(field), &at(field), PARAMS_MAX, &mut errors);
            let mut names = BTreeSet::new();
            for (i, item) in items.iter().enumerate() {
                let path = format!("{}.{i}", at(field));
                if let Some(o) = object(Some(item), &path, &["name", "description"], &mut errors) {
                    let name = text(o, "name", &format!("{path}.name"), 1, 64, &mut errors);
                    if !PARAM.is_match(&name) || !names.insert(name) {
                        errors.push(issue(
                            &format!("{path}.name"),
                            "must be a distinct camelCase name",
                        ));
                    }
                    text(
                        o,
                        "description",
                        &format!("{path}.description"),
                        1,
                        500,
                        &mut errors,
                    );
                }
            }
        }
        if let Some(c) = object(
            m.get("compatibility"),
            &at("compatibility"),
            &["runtime"],
            &mut errors,
        ) && c.get("runtime").and_then(Value::as_str) != Some(RUNTIME)
        {
            errors.push(issue(
                &at("compatibility.runtime"),
                &format!("this installation supports \"{RUNTIME}\" only"),
            ));
        }
        let files = array(m.get("files"), &at("files"), FILES_MAX, &mut errors);
        if files.is_empty() && m.get("files").is_some_and(Value::is_array) {
            errors.push(issue(&at("files"), "a package has an instructions file"));
        }
        for (i, f) in files.iter().enumerate() {
            let path = format!("{}.{i}", at("files"));
            let Some(o) = object(
                Some(f),
                &path,
                &["path", "kind", "digest", "bytes"],
                &mut errors,
            ) else {
                continue;
            };
            let p = o.get("path").and_then(Value::as_str).unwrap_or("");
            if !PATH.is_match(p) || p.split('/').any(|s| s == "." || s == "..") {
                errors.push(issue(
                    &format!("{path}.path"),
                    "must be a relative path of letters, digits, '.', '_', '-' with no '..'",
                ));
            }
            let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
            match kind {
                "instructions" | "data" => {}
                "executable" => errors.push(issue(
                    &format!("{path}.kind"),
                    "executable entries need a separately qualified worker path; this package format accepts reviewed instructions and data only",
                )),
                _ => errors.push(issue(
                    &format!("{path}.kind"),
                    "Invalid option: expected one of \"instructions\"|\"data\"",
                )),
            }
            let d = o.get("digest").and_then(Value::as_str).unwrap_or("");
            if !input::content_digest(d) {
                errors.push(issue(
                    &format!("{path}.digest"),
                    "must be sha256:<64 lowercase hex>",
                ));
            }
            let bytes = o.get("bytes").and_then(Value::as_i64).unwrap_or(-1);
            // The size limit is enforced on the actual bytes (413), and a false claim fails
            // verification (409); here only the shape.
            if bytes < 0 {
                errors.push(issue(
                    &format!("{path}.bytes"),
                    "must be a non-negative integer",
                ));
            }
            if declared
                .insert(p.to_owned(), (kind.to_owned(), d.to_owned(), bytes))
                .is_some()
            {
                errors.push(issue(&format!("{path}.path"), "listed twice"));
            }
        }
        if !declared.is_empty()
            && declared
                .values()
                .filter(|(k, _, _)| k == "instructions")
                .count()
                != 1
        {
            errors.push(issue(
                &at("files"),
                "a package has exactly one instructions file",
            ));
        }
    }
    // The files' text.
    let given = array(pkg.get("files"), "package.files", FILES_MAX, &mut errors);
    let mut contents: BTreeMap<String, String> = BTreeMap::new();
    for (i, f) in given.iter().enumerate() {
        let path = format!("package.files.{i}");
        let Some(o) = object(Some(f), &path, &["path", "content"], &mut errors) else {
            continue;
        };
        match (o.get("path").and_then(Value::as_str), o.get("content")) {
            (Some(p), Some(Value::String(c))) => {
                if contents.insert(p.to_owned(), c.clone()).is_some() {
                    errors.push(issue(&format!("{path}.path"), "listed twice"));
                }
            }
            (_, c) => errors.push(issue(
                &format!("{path}.content"),
                &format!("Invalid input: expected string, received {}", type_name(c)),
            )),
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    let total: usize = contents.values().map(String::len).sum();
    if let Some((p, c)) = contents.iter().find(|(_, c)| c.len() > FILE_BYTES_MAX) {
        return Err(too_large(format!(
            "{p} is {} bytes; a skill file holds at most {FILE_BYTES_MAX} bytes. Nothing was imported.",
            c.len()
        )));
    }
    if total > PACKAGE_BYTES_MAX {
        return Err(too_large(format!(
            "The package's files hold {total} bytes; a skill package holds at most {PACKAGE_BYTES_MAX} bytes. Nothing was imported."
        )));
    }
    let names: BTreeSet<_> = contents.keys().collect();
    if names != declared.keys().collect() {
        return Err(input::invalid(vec![issue(
            "package.files",
            "must hold exactly the files the manifest lists",
        )]));
    }
    let mut wrong = Vec::new();
    let mut files = Vec::new();
    for (p, (kind, d, bytes)) in &declared {
        let c = &contents[p];
        if digest(c.as_bytes()) != *d || c.len() as i64 != *bytes {
            wrong.push(p.as_str());
        }
        files.push((p.clone(), kind.clone(), c.clone()));
    }
    if !wrong.is_empty() {
        return Err(mismatch(format!(
            "Verification failed: the bytes of {} do not match the digest in the package's manifest. Nothing was previewed or installed.",
            wrong.join(", ")
        )));
    }
    let manifest = manifest.cloned().unwrap_or_default();
    let digest = package_digest(&manifest);
    Ok(Package {
        manifest,
        files,
        digest,
    })
}

/// A manifest for `files` (path, kind, content), with each file's digest and size.
pub(crate) fn manifest_files(files: &[(&str, &str, &str)]) -> Value {
    json!(
        files
            .iter()
            .map(
                |(p, k, c)| json!({"path":p,"kind":k,"digest":digest(c.as_bytes()),"bytes":c.len()})
            )
            .collect::<Vec<_>>()
    )
}

/// What changes from the installed manifest `old` to the candidate `new`.
pub(crate) fn diff(old: &Value, old_digest: &str, new: &Value, new_digest: &str) -> Value {
    let set = |v: &Value| strings(v).into_iter().collect::<BTreeSet<_>>();
    let (a, b) = (set(&old["requiredTools"]), set(&new["requiredTools"]));
    let files = |v: &Value| -> BTreeMap<String, String> {
        v["files"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|f| {
                (
                    f["path"].as_str().unwrap_or("").to_owned(),
                    f["digest"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect()
    };
    let (fa, fb) = (files(old), files(new));
    let mut changed = vec![];
    let mut unchanged = vec![];
    for (p, d) in &fb {
        match fa.get(p) {
            Some(o) if o == d => unchanged.push(json!({"path":p,"digest":d})),
            Some(o) => changed.push(json!({"path":p,"from":o,"to":d})),
            None => {}
        }
    }
    json!({
        "versionFrom": old["version"], "versionTo": new["version"],
        "digestFrom": old_digest, "digestTo": new_digest,
        "toolsAdded": b.difference(&a).collect::<Vec<_>>(),
        "toolsRemoved": a.difference(&b).collect::<Vec<_>>(),
        "toolsKept": a.intersection(&b).collect::<Vec<_>>(),
        "filesAdded": fb.iter().filter(|(p, _)| !fa.contains_key(*p)).map(|(p, d)| json!({"path":p,"digest":d})).collect::<Vec<_>>(),
        "filesRemoved": fa.iter().filter(|(p, _)| !fb.contains_key(*p)).map(|(p, d)| json!({"path":p,"digest":d})).collect::<Vec<_>>(),
        "filesChanged": changed,
        "filesUnchanged": unchanged,
        "inputsChanged": old["inputs"] != new["inputs"],
        "outputsChanged": old["outputs"] != new["outputs"],
    })
}

/// Semantic-version order of two `MAJOR.MINOR.PATCH` strings.
pub(crate) fn version_order(a: &str, b: &str) -> std::cmp::Ordering {
    let parts = |s: &str| {
        s.split('.')
            .map(|p| p.parse::<u32>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    parts(a).cmp(&parts(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn sample(source: &str) -> Value {
        let instructions = "Write the pull request description from the task's criteria.";
        let data = "heading,meaning\nWhy,the reason\n";
        let (pk, pn) = match source {
            "builtin" => ("platform", "AI Company OS"),
            "company" => ("company", "Acme"),
            _ => ("thirdParty", "Example Labs"),
        };
        let manifest = json!({
            "schema": SCHEMA, "key": "pr-write-up", "name": "PR write-up", "version": "1.0.0",
            "description": "Describes a change for its reviewer.",
            "publisher": {"kind": pk, "name": pn},
            "source": {"kind": source, "ref": if source == "thirdParty" { json!("https://example.test/skills/pr") } else { Value::Null }},
            "requiredTools": ["task_details"],
            "inputs": [{"name":"task","description":"The task being described"}],
            "outputs": [{"name":"description","description":"Markdown description"}],
            "compatibility": {"runtime": RUNTIME},
            "files": manifest_files(&[("SKILL.md","instructions",instructions),("data/headings.csv","data",data)]),
        });
        json!({"manifest": manifest, "files": [
            {"path":"SKILL.md","content":instructions},
            {"path":"data/headings.csv","content":data},
        ]})
    }

    #[test]
    fn each_source_parses_and_digests_the_canonical_manifest() {
        for source in SOURCES {
            let p = parse(Some(&sample(source)), source)
                .ok()
                .expect("a valid package");
            assert_eq!(p.key(), "pr-write-up");
            assert_eq!(p.digest, package_digest(&p.manifest));
            assert_eq!(p.files.len(), 2);
        }
        // Key order does not change the digest; content does.
        let a = json!({"b":1,"a":[{"y":"é","x":null}]});
        let b = json!({"a":[{"x":null,"y":"é"}],"b":1});
        assert_eq!(canonical(&a), r#"{"a":[{"x":null,"y":"é"}],"b":1}"#);
        assert_eq!(package_digest(&a), package_digest(&b));
    }

    #[test]
    fn altered_bytes_fail_verification() {
        let mut pkg = sample("thirdParty");
        pkg["files"][0]["content"] =
            json!("Write the pull request description from the task's criteria!");
        let err = parse(Some(&pkg), "thirdParty").unwrap_err();
        assert_eq!(err.description().1, "skill_digest_mismatch");
    }

    #[test]
    fn malformed_executable_and_oversized_packages_are_refused() {
        let bad = |f: &dyn Fn(&mut Value)| {
            let mut pkg = sample("company");
            f(&mut pkg);
            parse(Some(&pkg), "company").unwrap_err().description().1
        };
        assert_eq!(
            bad(&|p| p["manifest"]["schema"] = json!("other/v1")),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["extra"] = json!(1)),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["version"] = json!("1.0")),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["publisher"]["kind"] = json!("platform")),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["requiredTools"] = json!(["rm_rf"])),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["files"][1]["kind"] = json!("executable")),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["files"][1]["path"] = json!("../x")),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["files"]
                .as_array_mut()
                .unwrap()
                .pop()
                .map(|_| ())
                .unwrap()),
            "validation_failed"
        );
        assert_eq!(
            bad(&|p| p["manifest"]["compatibility"]["runtime"] = json!("other/2")),
            "validation_failed"
        );
        let big = "x".repeat(FILE_BYTES_MAX + 1);
        assert_eq!(
            bad(&|p| {
                p["files"][1]["content"] = json!(big);
                p["manifest"]["files"][1]["digest"] = json!(digest(big.as_bytes()));
                p["manifest"]["files"][1]["bytes"] = json!(FILE_BYTES_MAX);
            }),
            "payload_too_large"
        );
        // A third-party package names its origin; a company one may not claim another publisher.
        let mut tp = sample("thirdParty");
        tp["manifest"]["source"]["ref"] = Value::Null;
        assert!(parse(Some(&tp), "thirdParty").is_err());
        assert!(parse(Some(&sample("company")), "thirdParty").is_err());
    }

    #[test]
    fn the_diff_names_tools_and_files_that_change() {
        let old = parse(Some(&sample("company")), "company")
            .ok()
            .expect("a valid package");
        let mut next = sample("company");
        next["manifest"]["version"] = json!("1.1.0");
        next["manifest"]["requiredTools"] = json!(["task_details", "workspace_read"]);
        let p = parse(Some(&next), "company").ok().expect("a valid package");
        let d = diff(&old.manifest, &old.digest, &p.manifest, &p.digest);
        assert_eq!(d["toolsAdded"], json!(["workspace_read"]));
        assert_eq!(d["toolsKept"], json!(["task_details"]));
        assert_eq!(d["filesChanged"], json!([]));
        assert_eq!(d["filesUnchanged"].as_array().unwrap().len(), 2);
        assert_ne!(d["digestFrom"], d["digestTo"]);
        assert_eq!(
            version_order("1.10.0", "1.9.3"),
            std::cmp::Ordering::Greater
        );
    }
}
