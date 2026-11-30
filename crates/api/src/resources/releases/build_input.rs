use crate::http::Problem;
use crate::resources::{input, integration_input::string, valid_dto_uuid};
use crate::tenants::{issue, type_name};
use axum::extract::Request;
use serde_json::{Map, Value, json};

fn choice<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    options: &[&str],
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let value = obj.get(key).and_then(Value::as_str);
    if !value.is_some_and(|s| options.contains(&s)) {
        let choices = options
            .iter()
            .map(|s| json!(s).to_string())
            .collect::<Vec<_>>()
            .join("|");
        errors.push(issue(
            key,
            &format!("Invalid option: expected one of {choices}"),
        ));
    }
    value
}
fn printable(s: &str) -> bool {
    !s.chars()
        .any(|c| input::js_whitespace(c) || c < ' ' || c == '\x7f')
}
pub(super) fn http_url<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    if !obj.contains_key(key) {
        return None;
    }
    url_value(key, obj.get(key), errors)
}
pub(super) fn url_value<'a>(
    key: &str,
    value: Option<&'a Value>,
    errors: &mut Vec<Value>,
) -> Option<&'a str> {
    let raw = string(key, value, errors)?;
    let url = raw.trim_matches(input::js_whitespace);
    if !url::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https")) {
        errors.push(issue(key, "Invalid URL"));
    }
    if url.encode_utf16().count() > 500 {
        errors.push(issue(
            key,
            "Too big: expected string to have <=500 characters",
        ));
    }
    if !printable(url) {
        errors.push(issue(
            key,
            "must not contain whitespace or control characters",
        ));
    }
    Some(url)
}
pub(super) fn hex(s: &str, length: usize) -> bool {
    s.len() == length
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn artifact(v: &Value, index: usize, errors: &mut Vec<Value>) -> Option<Value> {
    let path = format!("artifacts.{index}");
    let Some(obj) = v.as_object() else {
        errors.push(issue(
            &path,
            &format!(
                "Invalid input: expected object, received {}",
                type_name(Some(v))
            ),
        ));
        return None;
    };
    let mut local = Vec::new();
    let name = input::text(obj.get("name"), "name", 1, 200, &mut local);
    if name.is_some_and(|s| {
        !s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/@:+-".contains(&b))
    }) {
        local.push(issue("name", "letters, digits and . _ / @ : + - only"));
    }
    let digest = string("digest", obj.get("digest"), &mut local);
    if digest.is_some_and(|s| !s.strip_prefix("sha256:").is_some_and(|h| hex(h, 64))) {
        local.push(issue("digest", "must be sha256:<64 lowercase hex>"));
    }
    let kind = choice(obj, "kind", &["container", "package", "bundle"], &mut local);
    let mut dto = json!({"name":name,"digest":digest,"kind":kind});
    if obj.contains_key("uri") {
        let uri = input::text(obj.get("uri"), "uri", 1, 500, &mut local);
        if uri.is_some_and(|s| !printable(s)) {
            local.push(issue(
                "uri",
                "must not contain whitespace or control characters",
            ))
        }
        dto["uri"] = json!(uri);
    }
    input::check_keys(obj, &["name", "digest", "kind", "uri"], &mut local);
    for mut error in local {
        error["path"] = json!(match error["path"].as_str() {
            Some("(body)") | None => path.clone(),
            Some(k) => format!("{path}.{k}"),
        });
        errors.push(error);
    }
    Some(dto)
}
pub(super) fn parse(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = Vec::new();
    let repository = string("repositoryId", obj.get("repositoryId"), &mut errors);
    if repository.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("repositoryId", "Invalid UUID"))
    }
    let revision = string("revision", obj.get("revision"), &mut errors);
    if revision.is_some_and(|s| !hex(s, 40)) {
        errors.push(issue(
            "revision",
            "must be a 40-character lowercase commit SHA",
        ))
    }
    let source = if obj.contains_key("source") {
        choice(obj, "source", &["api", "manual"], &mut errors)
    } else {
        Some("api")
    };
    let mut dto = json!({"repositoryId":repository,"revision":revision,"source":source});
    for key in ["externalId", "name"] {
        if obj.contains_key(key) {
            let field = input::text(obj.get(key), key, 1, 200, &mut errors);
            if key == "externalId"
                && field.is_some_and(|s| {
                    s.is_empty()
                        || !s
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._:/#-".contains(&b))
                })
            {
                errors.push(issue(key, "letters, digits and . _ : / # - only"));
            }
            dto[key] = json!(field);
        }
    }
    let status = choice(
        obj,
        "status",
        &["succeeded", "failed", "cancelled"],
        &mut errors,
    );
    dto["status"] = json!(status);
    if let Some(url) = http_url(obj, "url", &mut errors) {
        dto["url"] = json!(url);
    }
    let mut times = [None; 2];
    for (i, key) in ["startedAt", "finishedAt"].into_iter().enumerate() {
        if let Some(s) = string(key, obj.get(key), &mut errors) {
            times[i] = aicos_stop_reports::report_timestamp_millis(s);
            if times[i].is_none() {
                errors.push(issue(key, "Invalid ISO datetime"))
            }
            dto[key] = json!(s);
        }
    }
    let mut artifacts = Vec::new();
    match obj.get("artifacts") {
        None => {}
        Some(Value::Array(rows)) => {
            for (i, row) in rows.iter().enumerate() {
                if let Some(v) = artifact(row, i, &mut errors) {
                    artifacts.push(v)
                }
            }
            if rows.len() > 20 {
                errors.push(issue(
                    "artifacts",
                    "Too big: expected array to have <=20 items",
                ))
            }
        }
        other => errors.push(issue(
            "artifacts",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(other)
            ),
        )),
    }
    input::check_keys(
        obj,
        &[
            "repositoryId",
            "revision",
            "source",
            "externalId",
            "name",
            "status",
            "url",
            "startedAt",
            "finishedAt",
            "artifacts",
        ],
        &mut errors,
    );
    let refinable = errors.iter().all(|e| {
        !e["message"].as_str().is_some_and(|s| {
            s.starts_with("Invalid input:")
                || s.starts_with("Invalid option:")
                || s.starts_with("Unrecognized ")
        })
    });
    if refinable {
        if let [Some(start), Some(finish)] = times
            && finish < start
        {
            errors.push(issue("finishedAt", "must not precede startedAt"))
        }
        if status != Some("succeeded") && !artifacts.is_empty() {
            errors.push(issue("artifacts", "only a succeeded build has artifacts"))
        }
        let mut names = std::collections::HashSet::new();
        if artifacts.iter().any(|a| !names.insert(a["name"].as_str())) {
            errors.push(issue("artifacts", "names must be unique"))
        }
    }
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    dto["artifacts"] = Value::Array(artifacts);
    Ok(dto)
}
