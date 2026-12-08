//! Cowork 23c (ADR-0238 addendum): the Word lane of artifact production.
//!
//! A job of format `docx` delivers one native `.docx` whose requested title, sections, headings,
//! paragraphs, tables and (for a form) typed content controls stay editable after save and reopen.
//! It reuses the 23a job contract: preview and confirm against an authorized task, criterion,
//! pinned input revisions, employee/skill, location and limits ([`request`]); attempts leased,
//! re-hashed and completed under a fence ([`run`]); outputs, validation and reader receipts recorded
//! apart ([`handlers`]).
//!
//! Inputs are the criterion's evidence: at most one UTF-8 text/Markdown **source** (a section may
//! take the paragraphs under one of its headings) and at most one DOCX **template** (its styles are
//! carried; its body is replaced). Macro-bearing, externally linked or active-content templates are
//! refused in this initial profile.
//!
//! [`producer`] writes the package itself (WordprocessingML it composes, zipped with the `zip`
//! crate). [`validator`] is written apart: it opens the delivered bytes with its own ZIP reader and
//! XML scanner ([`docx`]), derives every expected heading, paragraph, table cell and control from
//! the pinned bytes and the request with its own source reader, and compares. Neither runs a
//! process, opens a file or reaches the network.
pub(in crate::resources) mod docx;
pub(in crate::resources) mod handlers;
pub(in crate::resources) mod producer;
pub(in crate::resources) mod request;
pub(in crate::resources) mod run;
pub(in crate::resources) mod validator;

/// The producer build recorded with every output (bump on any change to what it writes).
pub(in crate::resources) const PRODUCER_BUILD: &str = "aicos-docx-producer@2026.12.1";
/// The validator build recorded with every validation receipt.
pub(in crate::resources) const VALIDATOR_BUILD: &str = "aicos-docx-validator@2026.12.1";
/// What writes the package (recorded as provenance; the validator does not use it).
pub(in crate::resources) const WRITER: &str = "aicos-wordml+zip@9.8.2";
pub(in crate::resources) const DOCX_MIME: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/// Most sections, paragraphs per section, fields, table columns and table rows.
pub(in crate::resources) const SECTIONS_MAX: usize = 30;
pub(in crate::resources) const PARAGRAPHS_MAX: usize = 50;
pub(in crate::resources) const FIELDS_MAX: usize = 50;
pub(in crate::resources) const COLUMNS_MAX: usize = 10;
pub(in crate::resources) const ROWS_MAX: usize = 100;
/// Most paragraphs one section takes from the source.
pub(in crate::resources) const SOURCE_PARAGRAPHS_MAX: usize = 200;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum DocKind {
    Document,
    Form,
}

impl DocKind {
    pub(in crate::resources) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "document" => Self::Document,
            "form" => Self::Form,
            _ => return None,
        })
    }
    /// The output role (and artifact kind) this kind delivers.
    pub(in crate::resources) fn role(self) -> &'static str {
        match self {
            Self::Document => "document",
            Self::Form => "form",
        }
    }
    /// The reader operation that independently checks this kind.
    pub(in crate::resources) fn operation(self) -> &'static str {
        match self {
            Self::Document => "edit_reopen",
            Self::Form => "fill_form",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum FieldType {
    Text,
    Multiline,
    Date,
    Checkbox,
    Dropdown,
}

impl FieldType {
    pub(in crate::resources) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "text" => Self::Text,
            "multiline" => Self::Multiline,
            "date" => Self::Date,
            "checkbox" => Self::Checkbox,
            "dropdown" => Self::Dropdown,
            _ => return None,
        })
    }
    pub(in crate::resources) fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Multiline => "multiline",
            Self::Date => "date",
            Self::Checkbox => "checkbox",
            Self::Dropdown => "dropdown",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(in crate::resources) struct Table {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq)]
pub(in crate::resources) struct Section {
    pub id: String,
    pub heading: String,
    pub level: u8,
    pub paragraphs: Vec<String>,
    /// A heading of the text source whose paragraphs follow `paragraphs`.
    pub from_source: Option<String>,
    pub table: Option<Table>,
}

#[derive(Clone, Debug, PartialEq)]
pub(in crate::resources) struct Field {
    pub id: String,
    pub label: String,
    pub kind: FieldType,
    pub required: bool,
    pub default: Option<String>,
    pub options: Vec<String>,
    pub max_length: Option<u32>,
    pub section: String,
}

/// The validated request: what both the producer and the validator work from.
#[derive(Clone, Debug, PartialEq)]
pub(in crate::resources) struct Spec {
    pub kind: DocKind,
    pub title: String,
    pub sections: Vec<Section>,
    pub fields: Vec<Field>,
}

#[derive(Clone, Copy, Debug)]
pub(in crate::resources) struct Limits {
    pub max_input_bytes: usize,
    pub max_output_bytes: usize,
    pub timeout_seconds: u32,
}

/// A stable identifier: a lower-case letter, then up to 31 lower-case letters, digits or `_`.
pub(in crate::resources) fn stable_id(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// A calendar date `YYYY-MM-DD` (years 1900-9999).
pub(in crate::resources) fn iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let num = |r: std::ops::Range<usize>| s[r].parse::<u32>().ok().filter(|_| b[0].is_ascii_digit());
    let (Some(y), Some(m), Some(d)) = (num(0..4), num(5..7), num(8..10)) else {
        return false;
    };
    if !s.bytes().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return false;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1900..=9999).contains(&y) && (1..=days).contains(&d)
}

/// Whether a value meets a field's constraints (the reader-receipt check of a filled form).
pub(in crate::resources) fn admits(f: &Field, value: &str) -> Result<(), String> {
    match f.kind {
        FieldType::Checkbox if !matches!(value, "true" | "false") => {
            Err(format!("“{}” must be true or false", f.label))
        }
        FieldType::Date if !value.is_empty() && !iso_date(value) => {
            Err(format!("“{}” must be a date YYYY-MM-DD", f.label))
        }
        FieldType::Dropdown if !value.is_empty() && !f.options.iter().any(|o| o == value) => {
            Err(format!("“{}” must be one of its options", f.label))
        }
        _ => match f.max_length {
            Some(n) if value.chars().count() > n as usize => {
                Err(format!("“{}” is longer than {n} characters", f.label))
            }
            _ => Ok(()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_dates_and_constraints() {
        assert!(stable_id("contact_name"));
        assert!(!stable_id("Contact"));
        assert!(!stable_id("1a"));
        assert!(!stable_id(&"a".repeat(33)));
        assert!(iso_date("2024-02-29"));
        assert!(!iso_date("2023-02-29"));
        assert!(!iso_date("2026-13-01"));
        assert!(!iso_date("2026-1-01"));
        assert!(!iso_date("+026-01-01"));
        let f = Field {
            id: "plan".into(),
            label: "Plan".into(),
            kind: FieldType::Dropdown,
            required: true,
            default: None,
            options: vec!["Basic".into(), "Pro".into()],
            max_length: None,
            section: "s".into(),
        };
        assert!(admits(&f, "Pro").is_ok());
        assert!(admits(&f, "Gold").is_err());
        let c = Field { kind: FieldType::Checkbox, options: vec![], ..f.clone() };
        assert!(admits(&c, "maybe").is_err());
        let t = Field { kind: FieldType::Text, options: vec![], max_length: Some(3), ..f };
        assert!(admits(&t, "abcd").is_err());
        assert!(admits(&t, "abc").is_ok());
    }
}
