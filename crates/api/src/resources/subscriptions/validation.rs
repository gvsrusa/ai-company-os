use crate::{
    App,
    http::Problem,
    resources::{Tx, input, valid_dto_uuid},
    tenants::{issue, type_name},
};
use axum::extract::Request;
use serde_json::{Value, json};
use std::collections::HashSet;
use url::Url;

fn string<'a>(field: &str, value: Option<&'a Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    if let Some(s) = value.and_then(Value::as_str) {
        return Some(s);
    }
    errors.push(issue(
        field,
        &format!(
            "Invalid input: expected string, received {}",
            type_name(value)
        ),
    ));
    None
}

pub(super) fn creation(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let name = input::text(obj.get("name"), "name", 1, 200, &mut errors);
    if name.is_some_and(|s| s.encode_utf16().count() > 100) {
        errors.push(issue(
            "name",
            "Too big: expected string to have <=100 characters",
        ));
    }
    let types = obj.get("eventTypes");
    if let Some(types) = types.and_then(Value::as_array) {
        let mut seen = HashSet::new();
        let mut all_strings = true;
        for (i, v) in types.iter().enumerate() {
            let path = format!("eventTypes.{i}");
            if let Some(t) = string(&path, Some(v), &mut errors) {
                seen.insert(t);
                if !(3..=64).contains(&t.len())
                    || !t.as_bytes()[0].is_ascii_uppercase()
                    || !t.bytes().all(|c| c.is_ascii_alphanumeric())
                {
                    errors.push(issue(&path, "must be an event name like ConnectionCreated"));
                }
            } else {
                all_strings = false;
            }
        }
        if types.is_empty() {
            errors.push(issue(
                "eventTypes",
                "Too small: expected array to have >=1 items",
            ));
        }
        if types.len() > 50 {
            errors.push(issue(
                "eventTypes",
                "Too big: expected array to have <=50 items",
            ));
        }
        if all_strings && types.len() != seen.len() {
            errors.push(issue("eventTypes", "event types must be distinct"));
        }
    } else {
        errors.push(issue(
            "eventTypes",
            &format!(
                "Invalid input: expected array, received {}",
                type_name(types)
            ),
        ));
    }
    let target = string("targetUrl", obj.get("targetUrl"), &mut errors);
    if let Some(s) = target {
        if s.encode_utf16().count() > 500 {
            errors.push(issue(
                "targetUrl",
                "Too big: expected string to have <=500 characters",
            ));
        }
        if !Url::parse(s).is_ok_and(|u| {
            matches!(u.scheme(), "https" | "http")
                && u.username().is_empty()
                && u.password().is_none_or(str::is_empty)
                && u.query().is_none_or(str::is_empty)
                && u.fragment().is_none_or(str::is_empty)
        }) {
            errors.push(issue(
                "targetUrl",
                "must be an http(s) URL without credentials, query or fragment",
            ));
        }
    }
    let reference = string("secretRef", obj.get("secretRef"), &mut errors);
    if let Some(r) = reference
        && !r.split_once(':').is_some_and(|(scheme, n)| {
            matches!(scheme, "env" | "vault")
                && (3..=64).contains(&n.len())
                && n.as_bytes()[0].is_ascii_uppercase()
                && n.bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        })
    {
        errors.push(issue(
            "secretRef",
            "must be a secret reference like env:GITHUB_TOKEN or vault:GITHUB_TOKEN",
        ));
    }
    input::check_keys(
        obj,
        &["name", "eventTypes", "targetUrl", "secretRef"],
        &mut errors,
    );
    if errors.is_empty() {
        Ok(json!({"name":name,"eventTypes":types,"targetUrl":target,"secretRef":reference}))
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) fn redelivery(req: &Request) -> Result<Value, Problem> {
    let obj = input::object(req)?;
    let mut errors = vec![];
    let event = string("eventId", obj.get("eventId"), &mut errors);
    if event.is_some_and(|s| !valid_dto_uuid(s)) {
        errors.push(issue("eventId", "Invalid UUID"));
    }
    input::check_keys(obj, &["eventId"], &mut errors);
    if errors.is_empty() {
        Ok(json!({"eventId":event}))
    } else {
        Err(input::invalid(errors))
    }
}

pub(super) async fn assert_reference(
    app: &App,
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    reference: &str,
) -> Result<(), Problem> {
    let prefix = format!("T_{}_", tenant.replace('-', "").to_ascii_uppercase());
    let error = if let Some(name) = reference.strip_prefix("vault:") {
        if app.keyring.is_none() {
            return Err(Problem::StoreDisabled);
        }
        let status: Option<String> = sqlx::query_scalar(
            "SELECT status FROM tenant_secrets WHERE company_id=$1::text::uuid AND name=$2",
        )
        .bind(company)
        .bind(name)
        .fetch_optional(&mut **tx)
        .await?;
        match status.as_deref() {
            Some("active") => None,
            Some(_) => Some(format!("secret {name} was revoked")),
            None => Some(format!("no secret {name} in this company")),
        }
    } else if reference
        .strip_prefix("env:")
        .is_some_and(|name| name.starts_with(&prefix))
        || std::env::var("SHARED_SECRET_REFS")
            .unwrap_or_default()
            .split(',')
            .any(|r| r.trim() == reference)
    {
        None
    } else {
        Some("reference not permitted for this organization".into())
    };
    if let Some(msg) = error {
        return Err(Problem::SecretReferences(
            format!(
                "Secret references must be vault: secrets of this company, or env: references in this organization's namespace (env:{prefix}…) or shared by the operator."
            ),
            json!([issue("secretRef", &msg)]),
        ));
    }
    Ok(())
}

pub(super) fn target(value: &str, allow_loopback: bool) -> Result<(), Problem> {
    let url = Url::parse(value).map_err(|_| Problem::Internal)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !local {
        return Err(Problem::InvalidInput(
            "Event targets must use https.",
            json!([issue("targetUrl", "must be https")]),
        ));
    }
    if local && !allow_loopback {
        return Err(Problem::InvalidInput(
            "Loopback event targets are disabled on this deployment.",
            json!([issue(
                "targetUrl",
                "loopback targets are disabled (ALLOW_LOOPBACK_INTEGRATION_TARGETS)"
            )]),
        ));
    }
    Ok(())
}
