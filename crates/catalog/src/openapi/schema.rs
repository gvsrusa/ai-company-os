//! Offline copies of the schemas distributed with @readme/openapi-schemas 4.0.0.
use jsonschema::Validator;
use serde_json::Value;
use std::sync::LazyLock;

fn compile(source: &str, version31: bool) -> Validator {
    let mut schema: Value = serde_json::from_str(source).expect("embedded OpenAPI schema");
    if version31 {
        // The existing parser substitutes the object/boolean schema for the dynamic meta-schema
        // in these four positions. This permits application-specific JSON Schema dialects.
        let mut payload = schema["$defs"]["schema"].clone();
        payload.as_object_mut().unwrap().remove("$dynamicAnchor");
        schema["$defs"]["header"]["dependentSchemas"]["schema"]["properties"]["schema"] =
            payload.clone();
        for path in [
            "/$defs/schema",
            "/$defs/components/properties/schemas/additionalProperties",
            "/$defs/media-type/properties/schema",
            "/$defs/parameter/properties/schema",
        ] {
            *schema.pointer_mut(path).expect("pinned schema location") = payload.clone();
        }
    }
    jsonschema::options()
        .should_validate_formats(false)
        .build(&schema)
        .expect("compile embedded OpenAPI schema")
}
static V30: LazyLock<Validator> =
    LazyLock::new(|| compile(include_str!("schemas/3.0.json"), false));
static V31: LazyLock<Validator> = LazyLock::new(|| compile(include_str!("schemas/3.1.json"), true));

pub(super) fn valid(doc: &Value, version31: bool) -> bool {
    if version31 {
        V31.is_valid(doc)
    } else {
        V30.is_valid(doc)
    }
}
