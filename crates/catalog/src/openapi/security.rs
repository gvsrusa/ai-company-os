use serde_json::Value;

pub(super) fn valid(doc: &Value) -> bool {
    let Some(schemes) = doc["components"]["securitySchemes"].as_object() else {
        return true;
    };
    schemes.values().all(|s| {
        let allowed: &[&str] = match s["type"].as_str() {
            Some("http") => &["scheme", "bearerFormat"],
            Some("apiKey") => &["name", "in"],
            Some("openIdConnect") => &["openIdConnectUrl"],
            Some("mutualTLS") => &[],
            Some("oauth2")
                if s["flows"]
                    .as_object()
                    .is_some_and(|flows| !flows.is_empty()) =>
            {
                &["flows"]
            }
            _ => return false,
        };
        // Structural validation checks required fields, enum values and the grant definitions.
        // The parser also rejects entries mixing properties owned by different scheme types.
        [
            "name",
            "in",
            "scheme",
            "bearerFormat",
            "flows",
            "openIdConnectUrl",
        ]
        .into_iter()
        .all(|k| s.get(k).is_none() || allowed.contains(&k))
    })
}
