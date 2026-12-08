//! The Word validator (ADR-0238 addendum), written apart from the producer.
//!
//! Its expected values come only from the request and the pinned bytes: it reads the text source
//! with its own reader (the rule in the producer's module docs, implemented again here) and the
//! template with its own package reader ([`super::docx`]). It then opens the delivered package with
//! the same reader, refuses macro, active and externally linked content, and compares the title,
//! every heading (style, level, text and bookmark), paragraph, table cell and content control (tag,
//! label, type, options and value) with what was expected, and checks that nothing is protected or
//! locked so the document stays editable.
use super::docx::{self, Ev, attr};
use super::{DocKind, FieldType, Spec};
use serde_json::{Value as Json, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
pub(in crate::resources) struct Check {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(in crate::resources) struct ExpectedSection {
    pub id: String,
    pub heading: String,
    pub level: u8,
    pub paragraphs: Vec<String>,
    pub table: Option<(Vec<String>, Vec<Vec<String>>)>,
}

/// What the validator expects, from the request and pinned bytes alone.
#[derive(Debug, Clone)]
pub(in crate::resources) struct Expected {
    pub title: String,
    pub sections: Vec<ExpectedSection>,
    pub fields: Vec<String>,
    pub template_styles: Option<String>,
}

impl Expected {
    pub(in crate::resources) fn json(&self) -> Json {
        json!({
            "title": self.title,
            "headings": self.sections.iter().map(|s| s.heading.clone()).collect::<Vec<_>>(),
            "sections": self.sections.iter().map(|s| json!({"id":s.id,"paragraphs":s.paragraphs.len(),
                "table":s.table.as_ref().map(|(c, r)| json!({"columns":c.len(),"rows":r.len()}))})).collect::<Vec<_>>(),
            "fields": self.fields,
            "templateStylesSha256": self.template_styles,
        })
    }
}

pub(in crate::resources) struct Validation {
    pub passed: bool,
    pub checks: Vec<Check>,
    pub expected: Option<Expected>,
}

impl Validation {
    pub(in crate::resources) fn checks_json(&self) -> Json {
        Json::Array(
            self.checks
                .iter()
                .map(|c| json!({"id":c.id,"outcome":if c.passed {"passed"} else {"failed"},"detail":c.detail}))
                .collect(),
        )
    }
}

/// Validator check identifiers and labels, in the order they run.
pub(in crate::resources) const CHECKS: &[(&str, &str)] = &[
    ("archive_safe", "The package opens within bounds with no macro, active or external content"),
    ("package_types", "The main part is a Word document (not macro-enabled or a template)"),
    ("styles", "Heading and title styles are defined (a template's styles are carried unchanged)"),
    ("title", "The first paragraph is the requested title"),
    ("sections", "Every requested heading appears in order at its level, bookmarked by its id"),
    ("paragraphs", "Every section holds exactly the requested and source paragraphs"),
    ("tables", "Every requested table has its header row and cells"),
    ("form_controls", "Every field is one live content control with its id, label, type, options and default"),
    ("editable", "Nothing is protected or locked, so text, cells and controls stay editable"),
];

fn sha(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes)))
}

/// The validator's own reading of a text source: (heading, paragraphs) in order.
fn source_reading(bytes: &[u8]) -> Result<Vec<(String, Vec<String>)>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "The source is not UTF-8.".to_owned())?;
    let text = text.trim_start_matches('\u{FEFF}');
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    let mut words: Vec<&str> = Vec::new();
    let end_paragraph = |out: &mut Vec<(String, Vec<String>)>, words: &mut Vec<&str>| {
        if !words.is_empty() {
            if let Some((_, ps)) = out.last_mut() {
                ps.push(words.join(" "));
            }
            words.clear();
        }
    };
    for raw in text.lines() {
        let level = raw.chars().take_while(|&c| c == '#').count();
        let after = raw.get(level..).unwrap_or("");
        let is_heading = (1..=6).contains(&level) && after.chars().next().is_some_and(|c| c == ' ' || c == '\t');
        if is_heading {
            let mut words_h: Vec<&str> = after.split_whitespace().collect();
            // A closing run of `#` (its own word) is not part of the heading.
            if words_h.last().is_some_and(|w| w.chars().all(|c| c == '#')) {
                words_h.pop();
            }
            if !words_h.is_empty() {
                end_paragraph(&mut out, &mut words);
                out.push((words_h.join(" "), Vec::new()));
                continue;
            }
        }
        if raw.split_whitespace().next().is_none() {
            end_paragraph(&mut out, &mut words);
        } else {
            words.extend(raw.split_whitespace());
        }
    }
    end_paragraph(&mut out, &mut words);
    Ok(out)
}

/// Expected values from the request and the pinned bytes.
fn expected(spec: &Spec, template: Option<&[u8]>, source: Option<&[u8]>) -> Result<Expected, String> {
    let reading = match source {
        Some(b) => source_reading(b)?,
        None => Vec::new(),
    };
    let mut sections = Vec::new();
    for s in &spec.sections {
        let mut paragraphs = s.paragraphs.clone();
        if let Some(h) = &s.from_source {
            let (_, ps) = reading
                .iter()
                .find(|(x, _)| x == h)
                .ok_or_else(|| format!("The source has no heading “{h}”."))?;
            paragraphs.extend(ps.iter().cloned());
        }
        sections.push(ExpectedSection {
            id: s.id.clone(),
            heading: s.heading.clone(),
            level: s.level,
            paragraphs,
            table: s.table.as_ref().map(|t| (t.columns.clone(), t.rows.clone())),
        });
    }
    let template_styles = match template {
        None => None,
        Some(b) => {
            let parts = docx::entries(b).map_err(|e| e.detail)?;
            Some(sha(parts.get("word/styles.xml").ok_or("The template has no styles.")?))
        }
    };
    Ok(Expected {
        title: spec.title.clone(),
        sections,
        fields: spec.fields.iter().map(|f| f.id.clone()).collect(),
        template_styles,
    })
}

#[derive(Debug, Default, Clone)]
pub(in crate::resources) struct Control {
    pub tag: Option<String>,
    pub alias: Option<String>,
    pub kind: Option<&'static str>,
    pub multiline: bool,
    pub options: Vec<String>,
    pub full_date: Option<String>,
    pub checked: Option<bool>,
    pub content_locked: bool,
    pub text: String,
}

#[derive(Debug, Default, Clone)]
pub(in crate::resources) struct Para {
    pub style: Option<String>,
    pub text: String,
    pub bookmarks: Vec<String>,
    pub controls: Vec<Control>,
}

#[derive(Debug, Clone)]
pub(in crate::resources) enum Block {
    Para(Para),
    /// Rows of cells; whether the first row repeats as a header.
    Table(Vec<Vec<String>>, bool),
    /// A content control outside a paragraph.
    Stray,
}

/// The body of `word/document.xml` as blocks.
pub(in crate::resources) fn blocks(xml: &str) -> Result<Vec<Block>, String> {
    let ev = docx::scan(xml)?;
    let mut out = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut para: Option<Para> = None;
    let mut control: Option<Control> = None;
    let mut in_pr = false;
    let mut in_content = false;
    let mut table: Option<(Vec<Vec<String>>, bool)> = None;
    let mut cell: Option<String> = None;
    let mut in_t = false;
    for e in ev {
        match e {
            Ev::Open(name, _, attrs, empty) => {
                let depth_body = stack.iter().position(|n| n == "body");
                let top = depth_body.is_some_and(|d| stack.len() == d + 1);
                match name.as_str() {
                    "p" if table.is_none() && para.is_none() => {
                        if top {
                            para = Some(Para::default());
                            if empty {
                                out.push(Block::Para(para.take().unwrap_or_default()));
                            }
                        }
                    }
                    "p" if cell.as_ref().is_some_and(|c| !c.is_empty()) => {
                        if let Some(c) = cell.as_mut() {
                            c.push('\n');
                        }
                    }
                    "tbl" if top => table = Some((Vec::new(), false)),
                    "tblHeader" => {
                        if let Some((rows, h)) = table.as_mut() {
                            if rows.len() == 1 {
                                *h = true;
                            }
                        }
                    }
                    "tr" => {
                        if let Some((rows, _)) = table.as_mut() {
                            rows.push(Vec::new());
                        }
                    }
                    "tc" if table.is_some() => cell = Some(String::new()),
                    "pStyle" => {
                        if let (Some(p), None) = (para.as_mut(), control.as_ref()) {
                            p.style = attr(&attrs, "val").map(str::to_owned);
                        }
                    }
                    "bookmarkStart" => {
                        if let Some(p) = para.as_mut() {
                            p.bookmarks.extend(attr(&attrs, "name").map(str::to_owned));
                        }
                    }
                    "sdt" => {
                        if para.is_some() {
                            control = Some(Control::default());
                        } else if top || table.is_some() {
                            out.push(Block::Stray);
                        }
                    }
                    "sdtPr" => in_pr = true,
                    "sdtContent" => in_content = true,
                    "alias" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.alias = attr(&attrs, "val").map(str::to_owned);
                        }
                    }
                    "tag" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.tag = attr(&attrs, "val").map(str::to_owned);
                        }
                    }
                    "lock" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.content_locked = matches!(attr(&attrs, "val"), Some("contentLocked" | "sdtContentLocked"));
                        }
                    }
                    "text" | "date" | "dropDownList" | "comboBox" | "richText" | "picture" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.kind = Some(match name.as_str() {
                                "text" => "text",
                                "date" => "date",
                                "dropDownList" => "dropdown",
                                "comboBox" => "combo",
                                "richText" => "rich",
                                _ => "picture",
                            });
                            c.multiline = matches!(attr(&attrs, "multiLine"), Some("1" | "true" | "on"));
                            c.full_date = attr(&attrs, "fullDate").map(str::to_owned);
                        }
                    }
                    "checkbox" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.kind = Some("checkbox");
                        }
                    }
                    "checked" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.checked = Some(matches!(attr(&attrs, "val"), Some("1" | "true" | "on")));
                        }
                    }
                    "listItem" if in_pr => {
                        if let Some(c) = control.as_mut() {
                            c.options.extend(attr(&attrs, "value").map(str::to_owned));
                        }
                    }
                    "t" if !empty => in_t = true,
                    _ => {}
                }
                if !empty {
                    stack.push(name);
                }
            }
            Ev::Close(name) => {
                stack.pop();
                match name.as_str() {
                    "t" => in_t = false,
                    "sdtPr" => in_pr = false,
                    "sdtContent" => in_content = false,
                    "sdt" => {
                        if let (Some(p), Some(c)) = (para.as_mut(), control.take()) {
                            p.controls.push(c);
                        }
                    }
                    "p" if table.is_none() => {
                        if let Some(p) = para.take() {
                            out.push(Block::Para(p));
                        }
                    }
                    "tc" => {
                        if let (Some((rows, _)), Some(c)) = (table.as_mut(), cell.take()) {
                            if let Some(r) = rows.last_mut() {
                                r.push(c);
                            }
                        }
                    }
                    "tbl" => {
                        if let Some((rows, h)) = table.take() {
                            out.push(Block::Table(rows, h));
                        }
                    }
                    _ => {}
                }
            }
            Ev::Text(t) if in_t => {
                if let Some(c) = cell.as_mut() {
                    c.push_str(&t);
                } else if let (Some(c), true) = (control.as_mut(), in_content) {
                    c.text.push_str(&t);
                } else if let Some(p) = para.as_mut() {
                    p.text.push_str(&t);
                }
            }
            Ev::Text(_) => {}
        }
    }
    Ok(out)
}

/// One section of the delivered document as read back.
#[derive(Debug, Default, Clone)]
pub(in crate::resources) struct ReadSection {
    pub heading: String,
    pub level: Option<u8>,
    pub bookmarks: Vec<String>,
    pub paragraphs: Vec<String>,
    pub tables: Vec<(Vec<Vec<String>>, bool)>,
    pub controls: Vec<(String, Control)>,
}

/// Title and sections of the delivered body; the label text of a control's paragraph is kept with
/// the control, not as a body paragraph. Empty paragraphs are not counted.
pub(in crate::resources) fn read_back(blocks: &[Block]) -> (Option<(Option<String>, String)>, Vec<ReadSection>, usize) {
    let mut title = None;
    let mut sections: Vec<ReadSection> = Vec::new();
    let mut stray = 0;
    for (i, b) in blocks.iter().enumerate() {
        match b {
            Block::Para(p) if i == 0 => title = Some((p.style.clone(), p.text.clone())),
            Block::Para(p) => {
                let level = p
                    .style
                    .as_deref()
                    .and_then(|s| s.strip_prefix("Heading"))
                    .and_then(|n| n.parse::<u8>().ok());
                if level.is_some() {
                    sections.push(ReadSection {
                        heading: p.text.clone(),
                        level,
                        bookmarks: p.bookmarks.clone(),
                        ..Default::default()
                    });
                    continue;
                }
                let Some(s) = sections.last_mut() else {
                    if !p.text.is_empty() || !p.controls.is_empty() {
                        stray += 1;
                    }
                    continue;
                };
                if !p.controls.is_empty() {
                    for c in &p.controls {
                        s.controls.push((p.text.clone(), c.clone()));
                    }
                } else if !p.text.is_empty() {
                    s.paragraphs.push(p.text.clone());
                }
            }
            Block::Table(rows, h) => match sections.last_mut() {
                Some(s) => s.tables.push((rows.clone(), *h)),
                None => stray += 1,
            },
            Block::Stray => stray += 1,
        }
    }
    (title, sections, stray)
}

fn check(id: &'static str, passed: bool, detail: impl Into<String>) -> Check {
    Check {
        id,
        passed,
        detail: detail.into(),
    }
}

fn utf8(parts: &BTreeMap<String, Vec<u8>>, name: &str) -> Option<String> {
    parts.get(name).and_then(|b| String::from_utf8(b.clone()).ok())
}

/// Validate a delivered package against the request and the pinned bytes.
pub(in crate::resources) fn validate(spec: &Spec, template: Option<&[u8]>, source: Option<&[u8]>, package: &[u8]) -> Validation {
    let mut checks = Vec::new();
    let finish = |checks: Vec<Check>, expected: Option<Expected>| {
        let mut checks = checks;
        for (id, _) in CHECKS {
            if !checks.iter().any(|c: &Check| c.id == *id) {
                checks.push(check(id, false, "Not checked: an earlier check failed."));
            }
        }
        Validation {
            passed: checks.iter().all(|c| c.passed),
            checks,
            expected,
        }
    };
    let exp = match expected(spec, template, source) {
        Ok(e) => e,
        Err(d) => {
            checks.push(check("archive_safe", false, format!("Expected values could not be derived: {d}")));
            return finish(checks, None);
        }
    };
    // archive_safe
    let parts = match docx::entries(package) {
        Ok(p) => p,
        Err(e) => {
            checks.push(check("archive_safe", false, e.detail));
            return finish(checks, Some(exp));
        }
    };
    let mut unsafe_parts = Vec::new();
    for (name, bytes) in &parts {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with("vbaproject.bin") || lower.contains("activex") || lower.contains("/embeddings/") || lower.contains("vbadata") {
            unsafe_parts.push(format!("{name} is macro or active content"));
        }
        if name.ends_with(".rels") {
            let Ok(xml) = std::str::from_utf8(bytes) else {
                unsafe_parts.push(format!("{name} is not UTF-8"));
                continue;
            };
            match docx::scan(xml) {
                Err(e) => unsafe_parts.push(format!("{name}: {e}")),
                Ok(ev) => {
                    for e in ev {
                        if let Ev::Open(n, _, a, _) = e {
                            if n != "Relationship" {
                                continue;
                            }
                            if attr(&a, "TargetMode").is_some_and(|m| m.eq_ignore_ascii_case("external")) {
                                unsafe_parts.push(format!("{name} links outside the package"));
                            }
                            let ty = attr(&a, "Type").unwrap_or("");
                            if ["/attachedTemplate", "/oleObject", "/control", "/aFChunk", "/package"].iter().any(|t| ty.ends_with(t)) {
                                unsafe_parts.push(format!("{name} attaches {ty}"));
                            }
                        }
                    }
                }
            }
        }
    }
    let safe = unsafe_parts.is_empty();
    checks.push(check(
        "archive_safe",
        safe,
        if safe { format!("{} parts opened within bounds; no macro, active or external content.", parts.len()) } else { unsafe_parts.join("; ") },
    ));
    if !safe {
        return finish(checks, Some(exp));
    }
    // package_types
    let types = utf8(&parts, "[Content_Types].xml").unwrap_or_default();
    let mut main_type = None;
    let mut macro_type = false;
    if let Ok(ev) = docx::scan(&types) {
        for e in ev {
            if let Ev::Open(n, _, a, _) = e {
                let ct = attr(&a, "ContentType").unwrap_or("");
                if ct.to_ascii_lowercase().contains("macroenabled") {
                    macro_type = true;
                }
                if n == "Override" && attr(&a, "PartName") == Some("/word/document.xml") {
                    main_type = Some(ct.to_owned());
                }
            }
        }
    }
    let root_rels = utf8(&parts, "_rels/.rels").unwrap_or_default();
    let office_doc = docx::scan(&root_rels).ok().is_some_and(|ev| {
        ev.iter().any(|e| {
            matches!(e, Ev::Open(n, _, a, _) if n == "Relationship"
                && attr(a, "Type").is_some_and(|t| t.ends_with("/officeDocument"))
                && attr(a, "Target").map(|t| t.trim_start_matches('/')) == Some("word/document.xml"))
        })
    });
    let typed = !macro_type
        && main_type.as_deref() == Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")
        && office_doc;
    checks.push(check(
        "package_types",
        typed,
        if typed { "word/document.xml is the package's Word document part.".to_owned() } else { format!("Main part type is {:?}; office document relationship present: {office_doc}.", main_type) },
    ));
    // styles
    let styles = parts.get("word/styles.xml");
    let style_ids: BTreeSet<String> = styles
        .and_then(|b| std::str::from_utf8(b).ok())
        .and_then(|x| docx::scan(x).ok())
        .map(|ev| {
            ev.into_iter()
                .filter_map(|e| match e {
                    Ev::Open(n, _, a, _) if n == "style" => attr(&a, "styleId").map(str::to_owned),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let mut needed: Vec<String> = vec!["Title".into()];
    needed.extend(exp.sections.iter().map(|s| format!("Heading{}", s.level)));
    let missing: Vec<&String> = needed.iter().filter(|s| !style_ids.contains(*s)).collect();
    let carried = match (&exp.template_styles, styles) {
        (Some(want), Some(b)) => sha(b) == *want,
        (Some(_), None) => false,
        (None, _) => true,
    };
    checks.push(check(
        "styles",
        missing.is_empty() && carried,
        if !carried {
            "The template's styles were not carried unchanged.".to_owned()
        } else if missing.is_empty() {
            format!("Styles define Title and Heading levels used{}.", if exp.template_styles.is_some() { "; the template's styles are carried byte for byte" } else { "" })
        } else {
            format!("No style defined for {}.", missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "))
        },
    ));
    // body
    let body = match utf8(&parts, "word/document.xml").map(|x| blocks(&x)) {
        Some(Ok(b)) => b,
        other => {
            let why = match other {
                Some(Err(e)) => e,
                _ => "word/document.xml is missing or not UTF-8.".into(),
            };
            checks.push(check("title", false, why));
            return finish(checks, Some(exp));
        }
    };
    let (title, read, stray) = read_back(&body);
    let title_ok = title.as_ref().is_some_and(|(s, t)| s.as_deref() == Some("Title") && *t == exp.title);
    checks.push(check(
        "title",
        title_ok,
        if title_ok { format!("Title “{}”.", exp.title) } else { format!("Expected the Title paragraph “{}”, found {:?}.", exp.title, title) },
    ));
    let heads_ok = read.len() == exp.sections.len()
        && read.iter().zip(&exp.sections).all(|(r, e)| {
            r.heading == e.heading && r.level == Some(e.level) && r.bookmarks.contains(&format!("sec_{}", e.id))
        });
    checks.push(check(
        "sections",
        heads_ok && stray == 0,
        if heads_ok && stray == 0 {
            format!("{} headings in order at their levels.", read.len())
        } else {
            format!(
                "Expected headings {:?}; found {:?}{}.",
                exp.sections.iter().map(|s| (s.level, &s.heading)).collect::<Vec<_>>(),
                read.iter().map(|s| (s.level, &s.heading)).collect::<Vec<_>>(),
                if stray > 0 { format!(" and {stray} block(s) outside any section") } else { String::new() }
            )
        },
    ));
    let mut para_issues = Vec::new();
    let mut table_issues = Vec::new();
    let mut total_paragraphs = 0;
    for (i, e) in exp.sections.iter().enumerate() {
        let r = read.get(i).cloned().unwrap_or_default();
        total_paragraphs += e.paragraphs.len();
        if r.paragraphs != e.paragraphs {
            para_issues.push(format!("“{}” holds {} paragraph(s), expected {}", e.heading, r.paragraphs.len(), e.paragraphs.len()));
        }
        match (&e.table, r.tables.as_slice()) {
            (None, []) => {}
            (Some((cols, rows)), [(got, header)]) => {
                let mut want = vec![cols.clone()];
                want.extend(rows.iter().cloned());
                if *got != want || !header {
                    table_issues.push(format!("the table of “{}” differs from the request", e.heading));
                }
            }
            (want, got) => table_issues.push(format!("“{}” has {} table(s), expected {}", e.heading, got.len(), usize::from(want.is_some()))),
        }
    }
    checks.push(check(
        "paragraphs",
        para_issues.is_empty(),
        if para_issues.is_empty() { format!("{total_paragraphs} paragraphs as requested.") } else { para_issues.join("; ") },
    ));
    let tables = exp.sections.iter().filter(|s| s.table.is_some()).count();
    checks.push(check(
        "tables",
        table_issues.is_empty(),
        if table_issues.is_empty() { format!("{tables} table(s) with header rows and every cell.") } else { table_issues.join("; ") },
    ));
    // form_controls
    let mut control_issues = Vec::new();
    let mut seen = BTreeSet::new();
    let mut found = 0;
    for (i, s) in spec.sections.iter().enumerate() {
        let r = read.get(i).cloned().unwrap_or_default();
        let want: Vec<&super::Field> = spec.fields.iter().filter(|f| f.section == s.id).collect();
        found += r.controls.len();
        if r.controls.len() != want.len() {
            control_issues.push(format!("“{}” has {} control(s), expected {}", s.heading, r.controls.len(), want.len()));
            continue;
        }
        for (f, (label, c)) in want.iter().zip(&r.controls) {
            let tag = c.tag.clone().unwrap_or_default();
            if !seen.insert(tag.clone()) {
                control_issues.push(format!("id “{tag}” appears twice"));
            }
            let kind_ok = match f.kind {
                FieldType::Text => c.kind == Some("text") && !c.multiline,
                FieldType::Multiline => c.kind == Some("text") && c.multiline,
                FieldType::Date => c.kind == Some("date"),
                FieldType::Dropdown => c.kind == Some("dropdown") && c.options == f.options,
                FieldType::Checkbox => c.kind == Some("checkbox"),
            };
            let default = f.default.clone().unwrap_or_default();
            let value_ok = match f.kind {
                FieldType::Checkbox => c.checked == Some(default == "true"),
                FieldType::Date => c.text == default && c.full_date.as_deref().map(|d| d.get(..10).unwrap_or("")) == (!default.is_empty()).then_some(default.as_str()),
                _ => c.text == default,
            };
            let shown = if f.required { format!("{} (required): ", f.label) } else { format!("{}: ", f.label) };
            if tag != f.id || c.alias.as_deref() != Some(f.label.as_str()) || !kind_ok || !value_ok || *label != shown {
                control_issues.push(format!("field “{}” does not match its request", f.id));
            }
        }
    }
    let kind_ok = match spec.kind {
        DocKind::Document => found == 0,
        DocKind::Form => found == spec.fields.len() && found > 0,
    };
    checks.push(check(
        "form_controls",
        control_issues.is_empty() && kind_ok,
        if control_issues.is_empty() && kind_ok {
            match spec.kind {
                DocKind::Document => "No form controls, as requested for a document.".to_owned(),
                DocKind::Form => format!("{found} live content control(s), each with its id, label, type and default."),
            }
        } else if control_issues.is_empty() {
            format!("Found {found} control(s); expected {}.", spec.fields.len())
        } else {
            control_issues.join("; ")
        },
    ));
    // editable
    let settings = utf8(&parts, "word/settings.xml").unwrap_or_default();
    let protected = docx::scan(&settings).ok().is_some_and(|ev| {
        ev.iter().any(|e| {
            matches!(e, Ev::Open(n, _, a, _) if (n == "documentProtection" || n == "writeProtection")
                && attr(a, "enforcement").is_none_or(|v| matches!(v, "1" | "true" | "on")))
        })
    });
    let locked = read.iter().flat_map(|s| &s.controls).any(|(_, c)| c.content_locked);
    checks.push(check(
        "editable",
        !protected && !locked,
        if protected { "The document is protected against editing.".to_owned() } else if locked { "A content control's content is locked.".to_owned() } else { "Nothing is protected or locked.".to_owned() },
    ));
    finish(checks, Some(exp))
}

#[cfg(test)]
/// The delivered document as an independent reader would report it on open: headings, field ids
/// and table count (used to describe receipts in tests and to cross-check observations).
pub(in crate::resources) fn inventory(package: &[u8]) -> Option<(Vec<String>, Vec<String>, usize)> {
    let parts = docx::entries(package).ok()?;
    let body = blocks(&utf8(&parts, "word/document.xml")?).ok()?;
    let (_, read, _) = read_back(&body);
    Some((
        read.iter().map(|s| s.heading.clone()).collect(),
        read.iter().flat_map(|s| s.controls.iter().filter_map(|(_, c)| c.tag.clone())).collect(),
        read.iter().map(|s| s.tables.len()).sum(),
    ))
}

#[cfg(test)]
mod tests {
    use super::super::producer::{self, tests::{LIMITS, SOURCE, form}};
    use super::*;

    #[test]
    fn the_validator_reads_the_source_its_own_way() {
        let r = source_reading(SOURCE.as_bytes()).unwrap();
        assert_eq!(r[0].1, vec!["The supplier ships monthly.", "Second paragraph."]);
        assert_eq!(r[1], ("Other".into(), vec!["x".into()]));
    }

    #[test]
    fn a_produced_form_passes_every_check() {
        let spec = form();
        let p = producer::produce(&spec, None, Some((SOURCE.as_bytes(), "text/plain")), &LIMITS).unwrap();
        let v = validate(&spec, None, Some(SOURCE.as_bytes()), &p.docx);
        assert!(v.passed, "{:?}", v.checks);
        assert_eq!(v.checks.len(), CHECKS.len());
        let (heads, ids, tables) = inventory(&p.docx).unwrap();
        assert_eq!(heads, vec!["Summary", "Contact"]);
        assert_eq!(ids, vec!["name", "plan", "agree", "start"]);
        assert_eq!(tables, 1);
    }

    #[test]
    fn a_tampered_or_flattened_package_fails() {
        let spec = form();
        let p = producer::produce(&spec, None, Some((SOURCE.as_bytes(), "text/plain")), &LIMITS).unwrap();
        // The same request validated against a different source expects other paragraphs.
        let other = "# Background\nSomething else.\n";
        let v = validate(&spec, None, Some(other.as_bytes()), &p.docx);
        assert!(!v.passed);
        assert!(v.checks.iter().any(|c| c.id == "paragraphs" && !c.passed));
        // A document validated as if it were the request without fields: controls are extra.
        let mut doc = spec.clone();
        doc.kind = DocKind::Document;
        doc.fields.clear();
        let v = validate(&doc, None, Some(SOURCE.as_bytes()), &p.docx);
        assert!(v.checks.iter().any(|c| c.id == "form_controls" && !c.passed));
        // Bytes that are not a package fail closed.
        let v = validate(&spec, None, Some(SOURCE.as_bytes()), b"PK\x03\x04 not really");
        assert!(!v.passed);
        assert_eq!(v.checks.len(), CHECKS.len());
    }
}
