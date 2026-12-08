//! The validator's own bounded XLSX reader (ADR-0238). It shares nothing with the writer: it
//! opens the archive with explicit entry, size and ratio bounds, refuses macros, external links
//! and data connections, and reads cells, formulas, styles and chart ranges with a small XML
//! scanner of its own.
use std::collections::{BTreeMap, HashMap};
use std::io::Read as _;

/// Most entries in a workbook archive.
const ENTRIES_MAX: usize = 200;
/// Most uncompressed bytes of one entry and of the whole archive.
const ENTRY_BYTES_MAX: u64 = 16 * 1024 * 1024;
const TOTAL_BYTES_MAX: u64 = 64 * 1024 * 1024;
/// Most expansion of one entry over its compressed size (a zip bomb guard).
const RATIO_MAX: u64 = 200;

/// A refused archive: `reason` is a validator check outcome code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::resources) struct Refused {
    pub reason: &'static str,
    pub detail: String,
}

fn refused(reason: &'static str, detail: impl Into<String>) -> Refused {
    Refused {
        reason,
        detail: detail.into(),
    }
}

pub(in crate::resources) struct Book {
    files: HashMap<String, Vec<u8>>,
    /// (sheet name, part path) in workbook order.
    pub sheets: Vec<(String, String)>,
    shared: Vec<String>,
    /// Number format code per cell style index (`s` attribute).
    formats: Vec<String>,
    /// Whether the cell style's font is bold.
    bold: Vec<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub(in crate::resources) enum Value {
    Number(f64),
    Text(String),
    Bool(bool),
    Error(String),
    Empty,
}

#[derive(Debug, Clone)]
pub(in crate::resources) struct Cell {
    pub value: Value,
    /// The formula text without a leading `=`, unescaped.
    pub formula: Option<String>,
    pub style: usize,
}

/// Open and screen an archive. Refusals: `archive_malformed`, `archive_oversized`,
/// `macro_present`, `external_link_present`.
pub(in crate::resources) fn open(bytes: &[u8]) -> Result<Book, Refused> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|e| refused("archive_malformed", format!("Not a readable ZIP archive: {e}")))?;
    if zip.len() > ENTRIES_MAX {
        return Err(refused(
            "archive_oversized",
            format!("The archive has {} entries (at most {ENTRIES_MAX}).", zip.len()),
        ));
    }
    let mut files = HashMap::new();
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut f = zip
            .by_index(i)
            .map_err(|e| refused("archive_malformed", format!("Entry {i} is unreadable: {e}")))?;
        let name = f
            .name()
            .map_err(|e| refused("archive_malformed", format!("Entry {i} has no readable name: {e}")))?
            .into_owned();
        if name.starts_with('/') || name.split('/').any(|p| p == "..") || name.contains('\\') {
            return Err(refused("archive_malformed", format!("Unsafe entry name “{name}”.")));
        }
        let lower = name.to_ascii_lowercase();
        if lower.ends_with("vbaproject.bin") || lower.contains("vbadata") {
            return Err(refused("macro_present", "The workbook carries a macro project."));
        }
        if lower.starts_with("xl/externallinks/") || lower == "xl/connections.xml" {
            return Err(refused(
                "external_link_present",
                format!("The workbook links outside itself ({name})."),
            ));
        }
        let declared = f.size();
        if declared > ENTRY_BYTES_MAX
            || declared > f.compressed_size().max(1).saturating_mul(RATIO_MAX).max(64 * 1024)
        {
            return Err(refused("archive_oversized", format!("Entry “{name}” expands too far.")));
        }
        total += declared;
        if total > TOTAL_BYTES_MAX {
            return Err(refused("archive_oversized", "The archive expands past its bound."));
        }
        if f.is_dir() {
            continue;
        }
        let mut buf = Vec::with_capacity(declared as usize);
        (&mut f)
            .take(declared + 1)
            .read_to_end(&mut buf)
            .map_err(|e| refused("archive_malformed", format!("Entry “{name}” is damaged: {e}")))?;
        if buf.len() as u64 != declared {
            return Err(refused("archive_malformed", format!("Entry “{name}” misstates its size.")));
        }
        files.insert(name, buf);
    }
    let text = |files: &HashMap<String, Vec<u8>>, name: &str| -> Result<String, Refused> {
        let b = files
            .get(name)
            .ok_or_else(|| refused("archive_malformed", format!("The archive has no {name}.")))?;
        String::from_utf8(b.clone())
            .map_err(|_| refused("archive_malformed", format!("{name} is not UTF-8.")))
    };
    let types = text(&files, "[Content_Types].xml")?;
    if types.to_ascii_lowercase().contains("macroenabled") {
        return Err(refused("macro_present", "The workbook declares a macro-enabled type."));
    }
    // Relationships that leave the archive (external links, remote templates).
    for (name, b) in &files {
        if name.ends_with(".rels") {
            let s = String::from_utf8_lossy(b);
            for e in events(&s).map_err(|d| refused("archive_malformed", d))? {
                if let Ev::Open(tag, attrs, _) = e {
                    if local(tag) == "Relationship"
                        && attr(&attrs, "TargetMode").is_some_and(|m| m.eq_ignore_ascii_case("External"))
                    {
                        return Err(refused(
                            "external_link_present",
                            format!("A relationship in {name} points outside the workbook."),
                        ));
                    }
                }
            }
        }
    }
    let workbook = text(&files, "xl/workbook.xml")?;
    let rels = text(&files, "xl/_rels/workbook.xml.rels")?;
    let mut targets = HashMap::new();
    for e in events(&rels).map_err(|d| refused("archive_malformed", d))? {
        if let Ev::Open(tag, attrs, _) = e {
            if local(tag) == "Relationship" {
                if let (Some(id), Some(t)) = (attr(&attrs, "Id"), attr(&attrs, "Target")) {
                    let path = match t.strip_prefix('/') {
                        Some(abs) => abs.to_owned(),
                        None => format!("xl/{t}"),
                    };
                    targets.insert(id, path);
                }
            }
        }
    }
    let mut sheets = Vec::new();
    for e in events(&workbook).map_err(|d| refused("archive_malformed", d))? {
        if let Ev::Open(tag, attrs, _) = e {
            if local(tag) == "sheet" {
                let name = attr(&attrs, "name").unwrap_or_default();
                let id = attrs
                    .iter()
                    .find(|(k, _)| local(k) == "id")
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default();
                let path = targets.get(&id).cloned().ok_or_else(|| {
                    refused("archive_malformed", format!("Sheet “{name}” has no part."))
                })?;
                sheets.push((name, path));
            }
        }
    }
    let shared = match files.get("xl/sharedStrings.xml") {
        None => vec![],
        Some(b) => {
            let s = String::from_utf8(b.clone())
                .map_err(|_| refused("archive_malformed", "sharedStrings.xml is not UTF-8."))?;
            let mut out = Vec::new();
            let mut cur: Option<String> = None;
            let mut in_t = false;
            let mut in_rph = false;
            for e in events(&s).map_err(|d| refused("archive_malformed", d))? {
                match e {
                    Ev::Open(t, _, empty) => match local(t) {
                        "si" if !empty => cur = Some(String::new()),
                        "si" => out.push(String::new()),
                        "rPh" if !empty => in_rph = true,
                        "t" if !empty => in_t = true,
                        _ => {}
                    },
                    Ev::Close(t) => match local(t) {
                        "si" => out.push(cur.take().unwrap_or_default()),
                        "rPh" => in_rph = false,
                        "t" => in_t = false,
                        _ => {}
                    },
                    Ev::Text(x) if in_t && !in_rph => {
                        if let Some(c) = cur.as_mut() {
                            c.push_str(&x)
                        }
                    }
                    Ev::Text(_) => {}
                }
            }
            out
        }
    };
    let (formats, bold) = styles(files.get("xl/styles.xml").map(|b| String::from_utf8_lossy(b).into_owned()))?;
    Ok(Book {
        files,
        sheets,
        shared,
        formats,
        bold,
    })
}

const BUILTIN_FORMATS: &[(usize, &str)] = &[
    (0, "General"),
    (1, "0"),
    (2, "0.00"),
    (3, "#,##0"),
    (4, "#,##0.00"),
    (14, "mm-dd-yy"),
];

fn styles(xml: Option<String>) -> Result<(Vec<String>, Vec<bool>), Refused> {
    let Some(xml) = xml else {
        return Ok((vec!["General".into()], vec![false]));
    };
    let mut custom: HashMap<usize, String> = HashMap::new();
    let mut fonts: Vec<bool> = Vec::new();
    let mut xfs: Vec<(usize, usize)> = Vec::new();
    let mut section = "";
    let mut in_font = false;
    for e in events(&xml).map_err(|d| refused("archive_malformed", d))? {
        match e {
            Ev::Open(t, attrs, empty) => match local(t) {
                "numFmt" => {
                    if let (Some(id), Some(code)) = (attr(&attrs, "numFmtId"), attr(&attrs, "formatCode")) {
                        if let Ok(id) = id.parse() {
                            custom.insert(id, code);
                        }
                    }
                }
                "fonts" => section = "fonts",
                "cellXfs" => section = "cellXfs",
                "cellStyleXfs" => section = "cellStyleXfs",
                "font" if section == "fonts" => {
                    fonts.push(false);
                    in_font = !empty;
                }
                "b" if in_font => {
                    let on = attr(&attrs, "val").is_none_or(|v| v != "0" && v != "false");
                    if let Some(f) = fonts.last_mut() {
                        *f = on;
                    }
                }
                "xf" if section == "cellXfs" => {
                    let n = attr(&attrs, "numFmtId").and_then(|v| v.parse().ok()).unwrap_or(0);
                    let f = attr(&attrs, "fontId").and_then(|v| v.parse().ok()).unwrap_or(0);
                    xfs.push((n, f));
                }
                _ => {}
            },
            Ev::Close(t) => match local(t) {
                "font" => in_font = false,
                "fonts" | "cellXfs" | "cellStyleXfs" => section = "",
                _ => {}
            },
            Ev::Text(_) => {}
        }
    }
    let formats = xfs
        .iter()
        .map(|(n, _)| {
            custom.get(n).cloned().unwrap_or_else(|| {
                BUILTIN_FORMATS
                    .iter()
                    .find(|(id, _)| id == n)
                    .map_or_else(|| format!("builtin:{n}"), |(_, c)| (*c).to_owned())
            })
        })
        .collect();
    let bold = xfs.iter().map(|(_, f)| fonts.get(*f).copied().unwrap_or(false)).collect();
    Ok((formats, bold))
}

impl Book {
    pub(in crate::resources) fn sheet_names(&self) -> Vec<String> {
        self.sheets.iter().map(|(n, _)| n.clone()).collect()
    }

    pub(in crate::resources) fn format(&self, style: usize) -> &str {
        self.formats.get(style).map_or("General", String::as_str)
    }

    pub(in crate::resources) fn bold(&self, style: usize) -> bool {
        self.bold.get(style).copied().unwrap_or(false)
    }

    /// Every cell of the named sheet by zero-based (row, column).
    pub(in crate::resources) fn cells(&self, sheet: &str) -> Result<BTreeMap<(u32, u32), Cell>, Refused> {
        let path = self
            .sheets
            .iter()
            .find(|(n, _)| n == sheet)
            .map(|(_, p)| p)
            .ok_or_else(|| refused("sheet_missing", format!("The workbook has no sheet “{sheet}”.")))?;
        let xml = self
            .files
            .get(path)
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .ok_or_else(|| refused("archive_malformed", format!("Sheet part {path} is missing.")))?;
        let mut out = BTreeMap::new();
        let mut cur: Option<((u32, u32), String, usize)> = None;
        let mut field = "";
        let mut v = String::new();
        let mut f: Option<String> = None;
        let mut is = String::new();
        for e in events(&xml).map_err(|d| refused("archive_malformed", d))? {
            match e {
                Ev::Open(t, attrs, empty) => match local(t) {
                    "c" => {
                        let at = attr(&attrs, "r").and_then(|r| a1(&r)).ok_or_else(|| {
                            refused("archive_malformed", "A cell has no valid reference.")
                        })?;
                        let ty = attr(&attrs, "t").unwrap_or_else(|| "n".into());
                        let s = attr(&attrs, "s").and_then(|s| s.parse().ok()).unwrap_or(0);
                        v.clear();
                        is.clear();
                        f = None;
                        if empty {
                            out.insert(at, Cell { value: Value::Empty, formula: None, style: s });
                        } else {
                            cur = Some((at, ty, s));
                        }
                    }
                    "v" if !empty => field = "v",
                    "f" if !empty => {
                        field = "f";
                        f = Some(String::new());
                    }
                    "f" => f = Some(String::new()),
                    "t" if !empty => field = "is",
                    _ => {}
                },
                Ev::Text(x) => match field {
                    "v" => v.push_str(&x),
                    "f" => {
                        if let Some(f) = f.as_mut() {
                            f.push_str(&x)
                        }
                    }
                    "is" => is.push_str(&x),
                    _ => {}
                },
                Ev::Close(t) => match local(t) {
                    "v" | "f" | "t" => field = "",
                    "c" => {
                        let Some((at, ty, s)) = cur.take() else { continue };
                        let value = match ty.as_str() {
                            "s" => {
                                let i: usize = v.trim().parse().map_err(|_| {
                                    refused("archive_malformed", "A shared string index is not a number.")
                                })?;
                                Value::Text(self.shared.get(i).cloned().ok_or_else(|| {
                                    refused("archive_malformed", "A shared string index is out of range.")
                                })?)
                            }
                            "inlineStr" => Value::Text(is.clone()),
                            "str" => Value::Text(v.clone()),
                            "b" => Value::Bool(v.trim() == "1"),
                            "e" => Value::Error(v.clone()),
                            _ if v.trim().is_empty() => Value::Empty,
                            _ => Value::Number(v.trim().parse().map_err(|_| {
                                refused("archive_malformed", "A numeric cell is not a number.")
                            })?),
                        };
                        out.insert(at, Cell { value, formula: f.take(), style: s });
                    }
                    _ => {}
                },
            }
        }
        Ok(out)
    }

    /// Every range reference (`<c:f>`) in the workbook's charts, in document order per chart.
    pub(in crate::resources) fn chart_refs(&self) -> Result<Vec<String>, Refused> {
        let mut names: Vec<&String> = self
            .files
            .keys()
            .filter(|n| n.starts_with("xl/charts/chart") && n.ends_with(".xml"))
            .collect();
        names.sort();
        let mut out = Vec::new();
        for n in names {
            let xml = String::from_utf8_lossy(&self.files[n]).into_owned();
            let mut in_f = false;
            for e in events(&xml).map_err(|d| refused("archive_malformed", d))? {
                match e {
                    Ev::Open(t, _, empty) if local(t) == "f" && !empty => {
                        in_f = true;
                        out.push(String::new());
                    }
                    Ev::Close(t) if local(t) == "f" => in_f = false,
                    Ev::Text(x) if in_f => {
                        if let Some(last) = out.last_mut() {
                            last.push_str(&x)
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(out)
    }
}

/// Zero-based (row, column) of an A1 reference.
pub(in crate::resources) fn a1(r: &str) -> Option<(u32, u32)> {
    let split = r.find(|c: char| c.is_ascii_digit())?;
    let (letters, digits) = r.split_at(split);
    if letters.is_empty() || letters.len() > 3 || !letters.bytes().all(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let col = letters.bytes().fold(0u32, |a, b| a * 26 + u32::from(b - b'A' + 1)) - 1;
    let row: u32 = digits.parse().ok()?;
    (row >= 1).then(|| (row - 1, col))
}

pub(in crate::resources) enum Ev<'a> {
    /// Tag name, attributes (unescaped values), self-closing.
    Open(&'a str, Vec<(&'a str, String)>, bool),
    Close(&'a str),
    Text(String),
}

fn local(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

fn attr(attrs: &[(&str, String)], key: &str) -> Option<String> {
    attrs.iter().find(|(k, _)| *k == key).map(|(_, v)| v.clone())
}

/// Unescape the five predefined entities and numeric character references.
fn unescape(s: &str) -> Result<String, String> {
    if !s.contains('&') {
        return Ok(s.to_owned());
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let end = tail.find(';').ok_or("An entity is not terminated.")?;
        let ent = &tail[1..end];
        match ent {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ => {
                let n = if let Some(h) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                    u32::from_str_radix(h, 16).ok()
                } else if let Some(d) = ent.strip_prefix('#') {
                    d.parse().ok()
                } else {
                    None
                };
                out.push(n.and_then(char::from_u32).ok_or("An unknown entity is used.")?);
            }
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// A small, bounded XML scanner: elements, attributes and text. DTDs are refused.
pub(in crate::resources) fn events(xml: &str) -> Result<Vec<Ev<'_>>, String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while !rest.is_empty() {
        let Some(lt) = rest.find('<') else {
            if !rest.trim().is_empty() {
                out.push(Ev::Text(unescape(rest)?));
            }
            break;
        };
        if lt > 0 {
            out.push(Ev::Text(unescape(&rest[..lt])?));
        }
        rest = &rest[lt..];
        if let Some(r) = rest.strip_prefix("<?") {
            let end = r.find("?>").ok_or("A processing instruction is not closed.")?;
            rest = &r[end + 2..];
        } else if let Some(r) = rest.strip_prefix("<!--") {
            let end = r.find("-->").ok_or("A comment is not closed.")?;
            rest = &r[end + 3..];
        } else if let Some(r) = rest.strip_prefix("<![CDATA[") {
            let end = r.find("]]>").ok_or("A CDATA section is not closed.")?;
            out.push(Ev::Text(r[..end].to_owned()));
            rest = &r[end + 3..];
        } else if rest.starts_with("<!") {
            return Err("Document type declarations are not accepted.".into());
        } else if let Some(r) = rest.strip_prefix("</") {
            let end = r.find('>').ok_or("A closing tag is not closed.")?;
            out.push(Ev::Close(r[..end].trim()));
            rest = &r[end + 1..];
        } else {
            let r = &rest[1..];
            // Find the tag end outside quoted attribute values.
            let mut quote: Option<char> = None;
            let mut end = None;
            for (i, c) in r.char_indices() {
                match (quote, c) {
                    (Some(q), c) if c == q => quote = None,
                    (Some(_), _) => {}
                    (None, '"' | '\'') => quote = Some(c),
                    (None, '>') => {
                        end = Some(i);
                        break;
                    }
                    _ => {}
                }
            }
            let end = end.ok_or("A tag is not closed.")?;
            let body = &r[..end];
            let (body, empty) = match body.strip_suffix('/') {
                Some(b) => (b, true),
                None => (body, false),
            };
            let name_end = body.find(|c: char| c.is_whitespace()).unwrap_or(body.len());
            let name = &body[..name_end];
            if name.is_empty() {
                return Err("A tag has no name.".into());
            }
            let mut attrs = Vec::new();
            let mut a = body[name_end..].trim_start();
            while !a.is_empty() {
                let eq = a.find('=').ok_or("An attribute has no value.")?;
                let key = a[..eq].trim();
                let after = a[eq + 1..].trim_start();
                let q = after.chars().next().ok_or("An attribute value is missing.")?;
                if q != '"' && q != '\'' {
                    return Err("An attribute value is not quoted.".into());
                }
                let close = after[1..].find(q).ok_or("An attribute value is not closed.")?;
                attrs.push((key, unescape(&after[1..1 + close])?));
                a = after[close + 2..].trim_start();
            }
            out.push(Ev::Open(name, attrs, empty));
            rest = &r[end + 1..];
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_and_entities() {
        assert_eq!(a1("A1"), Some((0, 0)));
        assert_eq!(a1("AB12"), Some((11, 27)));
        assert_eq!(a1("A0"), None);
        assert_eq!(a1("a1"), None);
        assert_eq!(unescape("a&amp;b&lt;&#65;&#x42;").unwrap(), "a&b<AB");
        assert!(unescape("&bogus;").is_err());
        assert!(events("<!DOCTYPE x [<!ENTITY a 'b'>]><x/>").is_err());
    }

    #[test]
    fn scans_elements_attributes_and_text() {
        let ev = events("<?xml version=\"1.0\"?><a k='v&gt;'><b/>t&amp;<c:f>S!$A$1</c:f></a>").unwrap();
        let names: Vec<String> = ev
            .iter()
            .map(|e| match e {
                Ev::Open(n, a, empty) => format!("<{n}{}{}>", a.iter().map(|(k, v)| format!(" {k}={v}")).collect::<String>(), if *empty { "/" } else { "" }),
                Ev::Close(n) => format!("</{n}>"),
                Ev::Text(t) => t.clone(),
            })
            .collect();
        assert_eq!(names, vec!["<a k=v>>", "<b/>", "t&", "<c:f>", "S!$A$1", "</c:f>", "</a>"]);
    }

    #[test]
    fn refuses_what_is_not_a_zip() {
        assert_eq!(open(b"hello").err().map(|e| e.reason), Some("archive_malformed"));
    }
}
