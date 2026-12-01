//! Resolve only document-local pointers. Embedded JSON Schema resource boundaries are retained
//! when a pointer depends on them. Fragment anchors and dynamic keywords remain in schema data.
use super::map_entries;
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

fn data(k: &str) -> bool {
    matches!(k, "example" | "examples" | "default" | "const" | "enum")
}
fn for_children<'a>(v: &'a Value, mut f: impl FnMut(Option<&'a str>, &'a Value)) {
    match v {
        Value::Object(m) => {
            for (k, c) in m {
                f(Some(k), c)
            }
        }
        Value::Array(a) => {
            for c in a {
                f(None, c)
            }
        }
        _ => {}
    }
}
fn collect_refs(v: &Value, refs: &mut HashSet<String>) {
    for_children(v, |k, c| {
        if k == Some("$ref")
            && let Some(s) = c.as_str()
        {
            if !s.starts_with("#/") && s != "#" {
                refs.insert(s.to_owned());
            }
        } else if !k.is_some_and(data) {
            collect_refs(c, refs);
        }
    });
}
/// Invalid UTF-8 leaves the entire normalized URL fragment encoded. Replacing just the
/// invalid byte would change both the lookup key and the public missing-pointer message.
fn decode_fragment(reference: &str) -> std::borrow::Cow<'_, str> {
    if let Ok(decoded) = percent_decode_str(reference).decode_utf8() {
        return decoded;
    }
    let mut normalized = url::Url::parse("https://openapi.invalid/").expect("constant URL");
    let fragment = reference.strip_prefix('#').unwrap_or(reference);
    let body = fragment.trim_end_matches(' ');
    normalized.set_fragment(Some(body));
    format!(
        "#{}{}",
        normalized.fragment().unwrap_or_default(),
        &fragment[body.len()..]
    )
    .into()
}
fn depends(root: &Value, v: &Value) -> bool {
    if !std::ptr::eq(root, v)
        && let Some(id) = v.get("$id").and_then(Value::as_str)
    {
        return !id.starts_with('#') && url::Url::parse(id).is_err();
    }
    if let Some(reference) = v.get("$ref").and_then(Value::as_str) {
        let name = decode_fragment(reference);
        if name == "#"
            || name == "#/"
            || name
                .strip_prefix('#')
                .is_some_and(|p| root.pointer(p).is_some())
        {
            return true;
        }
    }
    let mut used = false;
    for_children(v, |k, c| {
        if !used && !k.is_some_and(data) {
            used = depends(root, c);
        }
    });
    used
}

pub(super) fn prepare(doc: &Value) -> Value {
    fn strip(v: &mut Value, refs: &HashSet<String>, root: bool) {
        match v {
            Value::Object(m) => {
                for (k, c) in m.iter_mut() {
                    if !data(k) {
                        strip(c, refs, false);
                    }
                }
                if !root
                    && let Some(id) = m.get("$id").and_then(Value::as_str)
                    && !refs.iter().any(|s| s.contains(id))
                    && !depends(v, v)
                {
                    v.as_object_mut().unwrap().shift_remove("$id");
                }
            }
            Value::Array(a) => {
                for c in a {
                    strip(c, refs, false)
                }
            }
            _ => {}
        }
    }
    let mut refs = HashSet::new();
    collect_refs(doc, &mut refs);
    let mut out = doc.clone();
    strip(&mut out, &refs, true);
    out
}

// Bound temporary dereferenced copies independently of the original contract size.
const MAX_PROJECTION_BYTES: usize = 16 * 1024 * 1024;
const MAX_PROJECTED_DEPTH: usize = 160;
const MAX_POINTER_REDIRECTIONS: usize = 128;
type Node = *const Value;
pub(super) struct References<'a> {
    scopes: HashMap<Node, &'a Value>,
    schema_edges: HashSet<Node>,
}
pub(super) enum Error {
    Missing(String),
    Limit,
}
impl<'a> References<'a> {
    pub(super) fn new(doc: &'a Value, version31: bool) -> Self {
        fn walk<'a>(
            v: &'a Value,
            scope: &'a Value,
            dynamic: bool,
            legacy: bool,
            scopes: &mut HashMap<Node, &'a Value>,
        ) {
            if !v.is_object() && !v.is_array() {
                return;
            }
            let legacy = match v.get("$schema").and_then(Value::as_str) {
                Some(s) if s.contains("draft-04/") => true,
                Some(s)
                    if [
                        "draft-06/",
                        "draft-07/",
                        "draft/2019-09/",
                        "draft/2020-12/",
                        "oas/3.1/",
                    ]
                    .iter()
                    .any(|prefix| s.contains(prefix)) =>
                {
                    false
                }
                _ => legacy,
            };
            let id = if legacy { "id" } else { "$id" };
            let scope = if dynamic
                && v.get(id)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                v
            } else {
                scope
            };
            scopes.insert(v, scope);
            for_children(v, |_, c| walk(c, scope, dynamic, legacy, scopes));
        }
        let mut scopes = HashMap::new();
        walk(
            doc,
            doc,
            version31 || doc.get("$id").is_some(),
            false,
            &mut scopes,
        );
        Self {
            scopes,
            schema_edges: HashSet::new(),
        }
    }
    /// Each named component schema is checked at its declaration. In a large graph,
    /// a pure reference to another declaration can stay a reference at a nested
    /// schema position. Keep resolving the same node normally when it is directly
    /// referenced by a media type or parameter: spec checks require its type/items.
    pub(super) fn fold_component_schemas(&mut self, doc: &'a Value) {
        fn visit(refs: &mut References<'_>, schema: &Value, named: &HashSet<Node>, nested: bool) {
            if nested
                && let Some(r) = local_ref(schema)
                && schema.as_object().is_some_and(|m| m.len() == 1)
                && refs
                    .target(schema, r, 0)
                    .is_ok_and(|target| named.contains(&(target as Node)))
            {
                refs.schema_edges.insert(schema);
                return;
            }
            for k in [
                "properties",
                "patternProperties",
                "$defs",
                "definitions",
                "dependentSchemas",
            ] {
                for (_, child) in map_entries(schema.get(k)) {
                    visit(refs, child, named, true);
                }
            }
            for k in ["allOf", "oneOf", "anyOf", "prefixItems"] {
                for child in schema[k].as_array().into_iter().flatten() {
                    visit(refs, child, named, true);
                }
            }
            for k in [
                "items",
                "additionalProperties",
                "not",
                "if",
                "then",
                "else",
                "contains",
                "propertyNames",
                "unevaluatedProperties",
                "unevaluatedItems",
            ] {
                if let Some(child) = schema.get(k) {
                    visit(refs, child, named, true);
                }
            }
        }
        let schemas = map_entries(doc["components"].get("schemas"));
        let named = schemas.iter().map(|(_, s)| *s as Node).collect();
        for (_, s) in schemas {
            visit(self, s, &named, false);
        }
    }
    fn target(&self, node: &Value, reference: &str, depth: usize) -> Result<&'a Value, Error> {
        if depth > MAX_POINTER_REDIRECTIONS {
            return Err(Error::Limit);
        }
        let printable = decode_fragment(reference);
        let mut current = *self.scopes.get(&(node as Node)).ok_or(Error::Limit)?;
        if reference == "#" {
            return Ok(current);
        }
        let tokens = printable
            .strip_prefix("#/")
            .unwrap_or("")
            .split('/')
            .map(|s| s.replace("~1", "/").replace("~0", "~"))
            .collect::<Vec<_>>();
        let mut i = 0;
        while i < tokens.len() {
            let key = &tokens[i];
            if current.get(key).is_none()
                && !std::ptr::eq(current, node)
                && let Some(r) = local_ref(current)
            {
                let resolved = self.target(current, r, depth + 1)?;
                if !std::ptr::eq(current, resolved) {
                    current = resolved;
                }
            }
            if let Some(c) = current
                .get(key)
                .or_else(|| current.as_array()?.get(key.parse::<usize>().ok()?))
            {
                current = c;
                i += 1;
                continue;
            }
            // Some bundled references use unescaped path keys such as /users/{id}.
            let mut matched = false;
            for end in (i + 2..=tokens.len()).rev() {
                if let Some(c) = current.get(tokens[i..end].join("/")) {
                    current = c;
                    i = end;
                    matched = true;
                    break;
                }
            }
            if !matched {
                return Err(Error::Missing(format!(
                    "Missing $ref pointer \"{printable}\". Token \"{key}\" does not exist."
                )));
            }
        }
        Ok(current)
    }
}
fn local_ref(v: &Value) -> Option<&str> {
    v.get("$ref")?
        .as_str()
        .filter(|s| *s == "#" || s.starts_with("#/"))
}
fn merge(base: Value, extension: Value) -> Value {
    match (base, extension) {
        (Value::Object(mut base), Value::Object(extra)) => {
            for (k, v) in extra {
                if let Some(old) = base.get_mut(&k) {
                    *old = merge(old.take(), v);
                } else {
                    base.insert(k, v);
                }
            }
            Value::Object(base)
        }
        (_, extra) => extra,
    }
}
pub(super) struct Projection {
    pub value: Value,
    pub cyclic: bool,
}
impl References<'_> {
    pub(super) fn project(&self, doc: &Value, ignore_cycles: bool) -> Result<Projection, Error> {
        let mut budget = MAX_PROJECTION_BYTES;
        self.copy(doc, ignore_cycles, &mut HashSet::new(), &mut budget, 0)
    }
    fn child(
        &self,
        value: &Value,
        ignore: bool,
        active: &mut HashSet<Node>,
        budget: &mut usize,
        depth: usize,
    ) -> Result<Projection, Error> {
        if self.schema_edges.contains(&(value as Node)) {
            return Ok(Projection {
                value: value.clone(),
                cyclic: false,
            });
        }
        self.copy(value, ignore, active, budget, depth)
    }
    fn copy(
        &self,
        v: &Value,
        ignore: bool,
        active: &mut HashSet<Node>,
        budget: &mut usize,
        depth: usize,
    ) -> Result<Projection, Error> {
        if depth > MAX_PROJECTED_DEPTH {
            return Err(Error::Limit);
        }
        let cost = 32 + v.as_str().map_or(0, str::len);
        *budget = budget.checked_sub(cost).ok_or(Error::Limit)?;
        let ptr = v as Node;
        if !active.insert(ptr) {
            return Ok(Projection {
                value: v
                    .get("$ref")
                    .map_or_else(|| serde_json::json!({}), |r| serde_json::json!({"$ref":r})),
                cyclic: true,
            });
        }
        let mut cyclic = false;
        let value = match v {
            Value::Object(m) if local_ref(v).is_some() => {
                let reference = local_ref(v).unwrap();
                let target = self.target(v, reference, 0)?;
                if active.contains(&(target as Node)) {
                    cyclic = true;
                    v.clone()
                } else {
                    let resolved = self.copy(target, ignore, active, budget, depth + 1)?;
                    cyclic = resolved.cyclic;
                    if cyclic && ignore {
                        v.clone()
                    } else if m.len() == 1 || !resolved.value.is_object() {
                        resolved.value
                    } else {
                        let mut out = Map::new();
                        for (k, c) in m {
                            if k != "$ref" {
                                let part = self.child(c, ignore, active, budget, depth + 1)?;
                                cyclic |= part.cyclic;
                                out.insert(k.clone(), part.value);
                            }
                        }
                        if let Value::Object(base) = resolved.value {
                            for (k, c) in base {
                                if let Some(extra) = out.get_mut(&k) {
                                    *extra = merge(c, extra.take());
                                } else {
                                    out.insert(k, c);
                                }
                            }
                        }
                        Value::Object(out)
                    }
                }
            }
            Value::Object(m) => {
                let mut out = Map::with_capacity(m.len());
                for (k, c) in map_entries(Some(v)) {
                    *budget = budget.checked_sub(k.len()).ok_or(Error::Limit)?;
                    let p = self.child(c, ignore, active, budget, depth + 1)?;
                    cyclic |= p.cyclic;
                    out.insert(k.clone(), p.value);
                }
                Value::Object(out)
            }
            Value::Array(a) => {
                let mut out = Vec::with_capacity(a.len());
                for c in a {
                    let p = self.child(c, ignore, active, budget, depth + 1)?;
                    cyclic |= p.cyclic;
                    out.push(p.value);
                }
                Value::Array(out)
            }
            _ => v.clone(),
        };
        active.remove(&ptr);
        Ok(Projection { value, cyclic })
    }
}
