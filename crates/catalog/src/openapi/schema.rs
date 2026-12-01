//! Offline copies of the schemas distributed with @readme/openapi-schemas 4.0.0.
use jsonschema::Validator;
use serde_json::Value;
use std::sync::LazyLock;

fn compile(source: &str, version31: bool) -> (Value, Validator) {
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
    let validator = jsonschema::options()
        .should_validate_formats(false)
        .build(&schema)
        .expect("compile embedded OpenAPI schema");
    (schema, validator)
}
static V30: LazyLock<(Value, Validator)> =
    LazyLock::new(|| compile(include_str!("schemas/3.0.json"), false));
static V31: LazyLock<(Value, Validator)> =
    LazyLock::new(|| compile(include_str!("schemas/3.1.json"), true));

pub(super) fn validator(version31: bool) -> &'static (Value, Validator) {
    if version31 { &V31 } else { &V30 }
}
