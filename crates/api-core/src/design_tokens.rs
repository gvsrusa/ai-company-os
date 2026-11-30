//! Validate the design token tree before publication and rendering (DES-005).
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

const TYPES: &[&str] = &["color", "dimension", "fontFamily", "fontWeight", "duration"];
static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$").unwrap());
static FAMILY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9 _-]{0,62}$").unwrap());
static DIMENSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:0|-?(?:[0-9]{1,5}(?:\.[0-9]{1,4})?|\.[0-9]{1,4})(?:px|rem|em))$").unwrap()
});
static DURATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]{1,6}(?:\.[0-9]{1,3})?(?:ms|s)$").unwrap());
static COLORS: LazyLock<Regex> = LazyLock::new(|| {
    let n = r"[0-9]{1,3}(?:\.[0-9]{1,4})?";
    // ECMAScript whitespace differs from Rust's Unicode whitespace on NEL and BOM.
    let ws =
        r"[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*";
    let comma = format!("{ws},{ws}");
    let alpha = format!("(?:{comma}(?:0|1|0?\\.[0-9]{{1,4}}|[0-9]{{1,3}}%))?");
    Regex::new(&format!(r"^(?:#(?:[A-Fa-f0-9]{{3,4}}|[A-Fa-f0-9]{{6}}|[A-Fa-f0-9]{{8}})|rgba?\({ws}{n}%?{comma}{n}%?{comma}{n}%?{alpha}{ws}\)|hsla?\({ws}{n}(?:deg)?{comma}{n}%{comma}{n}%{alpha}{ws}\))$")).unwrap()
});
const GENERIC: &[&str] = &[
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "math",
    "emoji",
];
const FAMILY_ERROR: &str =
    "fontFamily must be a family name or a list of up to 10 (letters, digits, spaces, _ and -)";

fn unit(value: &Value, units: &[&str], grammar: &Regex) -> Option<String> {
    let text = if let Some(s) = value.as_str() {
        s.to_owned()
    } else {
        let obj = value.as_object()?;
        let unit = obj.get("unit")?.as_str()?;
        let number = obj.get("value")?.as_f64()?;
        if obj.len() != 2 || !units.contains(&unit) || number.abs() >= 100_000.0 {
            return None;
        }
        format!("{}{unit}", ryu_js::Buffer::new().format_finite(number))
    };
    grammar.is_match(&text).then_some(text)
}

fn css(kind: &str, value: &Value) -> Result<String, &'static str> {
    match kind {
        "color" => value
            .as_str()
            .filter(|s| COLORS.is_match(s))
            .map(str::to_owned)
            .ok_or("color must be #hex, rgb()/rgba() or hsl()/hsla()"),
        "dimension" => unit(value, &["px", "rem", "em"], &DIMENSION)
            .ok_or("dimension must be a number with px, rem or em"),
        "duration" => unit(value, &["ms", "s"], &DURATION)
            .ok_or("duration must be a non-negative number with ms or s"),
        "fontWeight" => value
            .as_f64()
            .filter(|v| v.fract() == 0.0 && (100.0..=900.0).contains(v))
            .map(|v| (v as u16).to_string())
            .ok_or("fontWeight must be an integer from 100 to 900"),
        "fontFamily" => {
            let families = match value {
                Value::String(_) => std::slice::from_ref(value),
                Value::Array(a) if (1..=10).contains(&a.len()) => a,
                _ => return Err(FAMILY_ERROR),
            };
            families
                .iter()
                .map(|f| {
                    let name = f
                        .as_str()
                        .filter(|s| FAMILY.is_match(s) && s.trim() == *s)
                        .ok_or(FAMILY_ERROR)?;
                    Ok(if GENERIC.contains(&name) {
                        name.to_owned()
                    } else {
                        format!("\"{name}\"")
                    })
                })
                .collect::<Result<Vec<_>, _>>()
                .map(|s| s.join(", "))
        }
        _ => unreachable!("type checked before formatting"),
    }
}

#[derive(Default)]
pub struct Tokens {
    pub properties: Vec<Value>,
    pub errors: Vec<(String, String)>,
    seen: HashSet<String>,
}

impl Tokens {
    fn error(&mut self, path: &str, message: impl Into<String>) {
        self.errors.push((path.into(), message.into()));
    }

    fn visit(&mut self, node: &Value, path: &mut Vec<String>, inherited: Option<&str>) {
        let at = if path.is_empty() {
            "tokens".into()
        } else {
            format!("tokens.{}", path.join("."))
        };
        let Some(o) = node.as_object() else {
            self.error(&at, "must be an object (a group or a token)");
            return;
        };
        if path.len() > 6 {
            self.error(&at, "groups nest at most 6 levels");
            return;
        }
        let mut fields: Vec<_> = o.keys().collect();
        fields.sort_by_key(|k| aicos_js_json::stringify::array_index(k));
        for k in &fields {
            if k.starts_with('$') && !matches!(k.as_str(), "$type" | "$value" | "$description") {
                self.error(&format!("{at}.{k}"), "unsupported property");
            }
        }
        if o.get("$description")
            .is_some_and(|v| !v.as_str().is_some_and(|s| s.encode_utf16().count() <= 500))
        {
            self.error(
                &format!("{at}.$description"),
                "must be a string of at most 500 characters",
            );
        }
        let kind = match o.get("$type") {
            None => inherited,
            Some(v) => match v.as_str().filter(|v| TYPES.contains(v)) {
                Some(t) => Some(t),
                None => {
                    self.error(
                        &format!("{at}.$type"),
                        format!("must be one of {}", TYPES.join(", ")),
                    );
                    return;
                }
            },
        };
        if let Some(value) = o.get("$value") {
            if fields.iter().any(|k| !k.starts_with('$')) {
                self.error(&at, "a token cannot contain groups");
            }
            if path.is_empty() {
                self.error(&at, "the root must be a group");
                return;
            }
            let Some(t) = kind else {
                self.error(
                    &format!("{at}.$type"),
                    "a token needs a $type (here or on a group)",
                );
                return;
            };
            if value.as_str().is_some_and(|s| s.starts_with('{')) {
                self.error(&format!("{at}.$value"), "token aliases are not supported");
                return;
            }
            let css = match css(t, value) {
                Ok(css) => css,
                Err(msg) => {
                    self.error(&format!("{at}.$value"), msg);
                    return;
                }
            };
            let name = format!("--{}", path.join("-"));
            if self.seen.contains(&name) {
                self.error(&at, format!("duplicates the CSS property name {name}"));
                return;
            }
            if name.len() > 252
                || css.len() > 600
                || !css
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"#.,%() \"_-".contains(&b))
            {
                self.error(&at, "name or value is too long");
                return;
            }
            self.seen.insert(name.clone());
            if self.properties.len() >= 300 {
                self.error(&at, "at most 300 tokens");
                return;
            }
            self.properties
                .push(json!({"name":name,"path":path.join("."),"type":t,"css":css}));
            return;
        }
        for k in fields {
            if k.starts_with('$') {
                continue;
            }
            if !NAME.is_match(k) {
                self.error(
                    &format!("{at}.{k}"),
                    "names are 1-48 letters, digits, _ or -, starting with a letter or digit",
                );
                continue;
            }
            path.push(k.to_owned());
            self.visit(&o[k], path, kind);
            path.pop();
        }
    }
}

pub fn flatten(tree: &Value) -> Tokens {
    let mut result = Tokens::default();
    result.visit(tree, &mut Vec::new(), None);
    if result.errors.is_empty() && result.properties.is_empty() {
        result.error("tokens", "define at least one token");
    }
    result
}
