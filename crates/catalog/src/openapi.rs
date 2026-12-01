//! Validate self-contained OpenAPI 3.0/3.1 contracts and render their public diagnostics.
mod diagnostic_order;
mod diagnostics;
mod frame;
mod references;
mod schema;
mod security;
mod servers;
mod spec;
use crate::document::map_entries;
use aicos_js_json::collation::COLLATOR;
use serde_json::{Value, json};

const METHODS: [&str; 8] = [
    "get", "put", "post", "delete", "options", "head", "patch", "trace",
];

pub fn operations(doc: &Value) -> Value {
    let mut ops = Vec::new();
    for (path, item) in map_entries(doc.get("paths")) {
        for method in METHODS {
            if let Some(operation) = item
                .get(method)
                .filter(|op| op.is_object() || op.is_array())
            {
                ops.push((path, method, operation));
            }
        }
    }
    ops.sort_by(|a, b| {
        COLLATOR
            .compare(a.0, b.0)
            .then_with(|| COLLATOR.compare(a.1, b.1))
    });
    Value::Array(
        ops.into_iter()
            .map(|(path, method, op)| {
                json!({
                    "method": method.to_ascii_uppercase(),
                    "path": path,
                    "operationId": op["operationId"].as_str(),
                    "summary": op["summary"].as_str(),
                })
            })
            .collect(),
    )
}

const REFERENCE_LIMIT: &str =
    "contract could not be analysed: local references exceed the validation expansion limit";
pub fn check(doc: &Value) -> Value {
    match validate(doc) {
        Ok(result) => result,
        Err(references::Error::Missing(message)) => json!({"ok":false,"errors":[message]}),
        Err(references::Error::Limit) => json!({"ok":false,"errors":[REFERENCE_LIMIT]}),
    }
}

fn validate(doc: &Value) -> Result<Value, references::Error> {
    if !doc.is_object() {
        return Ok(json!({"ok":false,"errors":["contract must be a JSON object"]}));
    }
    let version = doc["openapi"].as_str().unwrap_or_default();
    let (prefix, patch) = version.rsplit_once('.').unwrap_or_default();
    if !matches!(prefix, "3.0" | "3.1")
        || patch.is_empty()
        || !patch.bytes().all(|b| b.is_ascii_digit())
    {
        return Ok(
            json!({"ok":false,"errors":["only OpenAPI 3.0.x and 3.1.x documents are supported"]}),
        );
    }
    let errors = crate::document::preflight(doc, false);
    if !errors.is_empty() {
        return Ok(json!({"ok":false,"errors":errors}));
    }
    let version31 = prefix == "3.1";
    let prepared = references::prepare(doc);
    let mut refs = references::References::new(&prepared, version31);
    let projected = refs.project(&prepared, true).or_else(|e| match e {
        references::Error::Limit => {
            refs.fold_component_schemas(&prepared);
            refs.project(&prepared, true)
        }
        missing => Err(missing),
    })?;
    let expanded = projected.value;
    let security = security::errors(&expanded);
    if !security.is_empty() {
        return Ok(json!({"ok":false,"errors":security}));
    }
    if map_entries(expanded.get("paths"))
        .iter()
        .any(|(key, _)| !key.starts_with('/'))
    {
        return Ok(
            json!({"ok":false,"errors":["Entries in the OpenAPI `paths` object must begin with a leading slash."]}),
        );
    }
    let (schema, validator) = schema::validator(version31);
    if !validator.is_valid(&expanded) {
        return Ok(json!({"ok":false,"errors":diagnostics::errors(&expanded,schema,validator)}));
    }
    let expanded = if projected.cyclic {
        refs.project(&prepared, false)?.value
    } else {
        expanded
    };
    let errors = spec::errors(&expanded, version31);
    if !errors.is_empty() {
        return Ok(json!({"ok":false,"errors":errors}));
    }
    let ops = operations(doc);
    if ops.as_array().unwrap().len() > 2000 {
        return Ok(json!({"ok":false,"errors":["too many operations (max 2000)"]}));
    }
    Ok(
        json!({"ok":true,"title":doc["info"]["title"].as_str().unwrap_or_default(),"openapi":version,"operations":ops}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_each_schema_and_the_resolved_operation() {
        for version in ["3.0.3", "3.1.0"] {
            let mut doc = json!({"openapi":version,"info":{"title":"Example","version":"1"},"paths":{"/jobs/{id}":{
                "get":{"operationId":"getJob","parameters":[{"$ref":"#/components/parameters/JobId"}],"responses":{"200":{"description":"ok"}}}}},
                "components":{"parameters":{"JobId":{"name":"id","in":"path","required":true,"schema":{"type":"string"}}}}});
            assert_eq!(check(&doc)["operations"][0]["operationId"], "getJob");
            doc["components"]["parameters"]["JobId"]["required"] = json!(false);
            assert_eq!(check(&doc)["ok"], false);
        }
    }
    #[test]
    fn checks_duplicate_operations_and_structural_diagnostics() {
        let mut doc = json!({"openapi":"3.1.0","info":{"title":"API","version":"1"},"paths":{"/a":{"get":{"operationId":"dup"}},"/b":{"post":{"operationId":"dup"}}}});
        assert_eq!(
            check(&doc)["errors"][0],
            "The operationId `dup` is duplicated and must be made unique."
        );
        doc["paths"]["/b"]["post"]["operationId"] = json!("other");
        assert_eq!(check(&doc)["ok"], true);
        doc["info"]["bogus"] = json!(1);
        assert_eq!(check(&doc)["ok"], false);
        doc["info"].as_object_mut().unwrap().remove("bogus");
        doc["components"] = json!({"schemas":{"Tree":{"properties":{"child":{"$ref":"#/components/schemas/Tree"}}}}});
        assert_eq!(check(&doc)["ok"], true);
    }
    #[test]
    fn limits_expansion_outside_independently_validated_component_schemas() {
        let mut doc = json!({"openapi":"3.1.0","info":{"title":"Test","version":"1"},"paths":{"/p":{}},"x-chain":{}});
        for i in 0..190 {
            doc["x-chain"][i.to_string()] = json!({"$ref":format!("#/x-chain/{}",i+1)});
        }
        doc["x-chain"]["190"] = json!("end");
        assert_eq!(check(&doc), json!({"ok":false,"errors":[REFERENCE_LIMIT]}));
    }
}
