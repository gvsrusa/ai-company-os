//! Index schema positions so recursive schema references retain their identity during a bounded
//! projection. A cycle in parameters, responses or arbitrary JSON examples remains inconclusive.
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use url::Url;

type Node = *const Value;
pub(super) struct References<'a> {
    doc: &'a Value,
    schemas: HashMap<Node, &'a Value>,
    anchors: HashMap<(Node, &'a str), &'a Value>,
    dynamic_anchors: HashSet<(Node, &'a str)>,
}
impl<'a> References<'a> {
    pub(super) fn new(doc: &'a Value, version31: bool) -> Option<Self> {
        let mut refs = Self {
            doc,
            schemas: HashMap::new(),
            anchors: HashMap::new(),
            dynamic_anchors: HashSet::new(),
        };
        let mut ids = HashSet::new();
        for schema in doc["components"]["schemas"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            let resource = match schema.get("$id") {
                None => doc,
                Some(id) if version31 => {
                    let id = id.as_str()?;
                    let url = Url::parse(id).ok()?;
                    if url.fragment().is_some() || !ids.insert(url) {
                        return None;
                    }
                    schema
                }
                Some(_) => return None,
            };
            refs.index(schema, resource, version31)?;
        }
        Some(refs)
    }

    fn index(&mut self, schema: &'a Value, resource: &'a Value, version31: bool) -> Option<()> {
        if !schema.is_object() {
            return Some(());
        }
        if schema.get("$id").is_some() && !std::ptr::eq(schema, resource) {
            return None;
        }
        self.schemas.insert(schema, resource);
        if let Some(anchor) = schema.get("$anchor") {
            let anchor = anchor.as_str()?;
            if !version31
                || anchor.is_empty()
                || !anchor.is_ascii()
                || self.anchors.insert((resource, anchor), schema).is_some()
            {
                return None;
            }
        }
        if let Some(anchor) = schema.get("$dynamicAnchor") {
            let anchor = anchor.as_str()?;
            if !version31
                || anchor.is_empty()
                || !anchor.is_ascii()
                || !self.dynamic_anchors.insert((resource, anchor))
            {
                return None;
            }
        }
        for key in [
            "properties",
            "patternProperties",
            "definitions",
            "$defs",
            "dependentSchemas",
        ] {
            for child in schema[key].as_object().into_iter().flat_map(|v| v.values()) {
                self.index(child, resource, version31)?;
            }
        }
        for key in [
            "items",
            "contains",
            "additionalProperties",
            "unevaluatedProperties",
            "propertyNames",
            "not",
            "if",
            "then",
            "else",
            "additionalItems",
            "unevaluatedItems",
        ] {
            if let Some(child) = schema.get(key) {
                self.index(child, resource, version31)?;
            }
        }
        for key in ["allOf", "anyOf", "oneOf", "prefixItems", "items"] {
            for child in schema[key].as_array().into_iter().flatten() {
                self.index(child, resource, version31)?;
            }
        }
        Some(())
    }

    pub(super) fn is_schema(&self, node: &Value) -> bool {
        self.schemas.contains_key(&(node as Node))
    }

    pub(super) fn known_dynamic_ref(&self, node: &Value) -> bool {
        // OpenAPI 3.1 permits an embedded JSON Schema dialect. When checking the OpenAPI
        // document, a dynamic reference stays in that payload; it does not dereference to
        // an OpenAPI parameter or response. Recognize only an anchor declared in this resource.
        let Some(resource) = self.schemas.get(&(node as Node)) else {
            return false;
        };
        node["$dynamicRef"]
            .as_str()
            .and_then(|r| r.strip_prefix('#'))
            .is_some_and(|name| self.dynamic_anchors.contains(&(*resource, name)))
    }

    pub(super) fn target(&self, node: &Value, name: &str) -> Option<&'a Value> {
        let resource = self
            .schemas
            .get(&(node as Node))
            .copied()
            .unwrap_or(self.doc);
        let fragment = name.strip_prefix('#')?;
        if fragment.contains('%') {
            return None;
        }
        if fragment.is_empty() {
            return (!std::ptr::eq(resource, self.doc)).then_some(resource);
        }
        if !fragment.starts_with('/') {
            return self.anchors.get(&(resource, fragment)).copied();
        }
        if std::ptr::eq(resource, self.doc) {
            return self.doc.pointer(fragment);
        }
        // A scoped pointer and a document pointer may name different objects. Defer the ambiguous
        // case to the parser, which also handles nested resource IDs and dynamic scopes.
        match (resource.pointer(fragment), self.doc.pointer(fragment)) {
            (Some(target), None) | (None, Some(target)) => Some(target),
            _ => None,
        }
    }
}
