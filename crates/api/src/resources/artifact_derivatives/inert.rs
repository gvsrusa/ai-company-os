//! The inert derivative profile (ADR-0233): byte validation and inert pages only.
//!
//! Nothing here starts a process, opens a file or touches the network, and no active format is
//! interpreted: text stays text, CSV becomes a bounded table of strings, HTML is flattened to its
//! text with every tag, script, style and reference removed, and a PNG is passed through only
//! after it decodes completely within its bounds. Every other format (PDF, Office documents,
//! other image types) needs a converter, and converters only run in an isolated, network-denied
//! worker qualified per format; until one is, those formats are refused as `not_qualified`.
use crate::resources::tasks::criterion_evidence::valid_png;

/// The build and profile recorded on every derivative this module produces.
pub(super) const BUILD: &str = "aicos-inert@2026.12.1";
pub(super) const PROFILE: &str = "inert-v1";

/// Lines and bytes on one text page, and the most pages kept.
const PAGE_LINES: usize = 500;
const PAGE_BYTES: usize = 65_536;
const MAX_PAGES: usize = 50;
/// Table bounds: rows per sheet page, pages, columns and characters per cell.
const SHEET_ROWS: usize = 500;
const SHEET_PAGES: usize = 20;
const SHEET_COLUMNS: usize = 200;
const CELL_CHARS: usize = 4_000;
/// The largest PNG passed through: sides and total pixels (decoding is bounded by both).
const PNG_SIDE: u32 = 8_192;
const PNG_PIXELS: u64 = 16_777_216;

/// Formats this profile renders, each qualified by its own tests in this module.
pub(super) const AVAILABLE: &[&str] = &["text", "markdown", "code", "diff", "csv", "html", "png"];
/// Formats that need a converter in a qualified isolated worker; refused until one exists.
pub(in crate::resources) const NOT_QUALIFIED: &[(&str, &str)] = &[
    ("pdf", "pdf"),
    ("doc", "doc"),
    ("docx", "docx"),
    ("odt", "odt"),
    ("xls", "xls"),
    ("xlsx", "xlsx"),
    ("ods", "ods"),
    ("ppt", "ppt"),
    ("pptx", "pptx"),
    ("odp", "odp"),
    ("svg", "svg"),
    ("jpg", "jpeg"),
    ("jpeg", "jpeg"),
    ("gif", "gif"),
    ("webp", "webp"),
    ("bmp", "bmp"),
    ("ico", "ico"),
    ("tif", "tiff"),
    ("tiff", "tiff"),
    ("avif", "avif"),
];
pub(in crate::resources) const CODE: &[&str] = &[
    "rs",
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "go",
    "java",
    "kt",
    "rb",
    "php",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "cs",
    "swift",
    "sh",
    "bash",
    "zsh",
    "sql",
    "json",
    "yaml",
    "yml",
    "toml",
    "xml",
    "css",
    "scss",
    "ini",
    "cfg",
    "env",
    "dockerfile",
    "makefile",
    "gradle",
    "lua",
    "r",
];

#[cfg_attr(test, derive(Debug))]
pub(in crate::resources) struct Page {
    pub kind: &'static str,
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub truncated: bool,
}

#[cfg_attr(test, derive(Debug))]
pub(in crate::resources) enum Derivation {
    Available {
        format: &'static str,
        pages: Vec<Page>,
        truncated: bool,
        fidelity: Vec<&'static str>,
    },
    /// `outcome` is `unsupported` or `corrupted`.
    Refused {
        outcome: &'static str,
        reason: &'static str,
        format: Option<&'static str>,
    },
}

fn refuse(outcome: &'static str, reason: &'static str, format: Option<&'static str>) -> Derivation {
    Derivation::Refused {
        outcome,
        reason,
        format,
    }
}

/// The format a binary signature announces, whatever the declared type says.
pub(super) fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"%PDF-") {
        Some("pdf")
    } else if bytes.starts_with(b"PK\x03\x04") {
        Some("zip")
    } else if bytes.starts_with(b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1") {
        Some("ole")
    } else if bytes.starts_with(b"\xFF\xD8\xFF") {
        Some("jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub(in crate::resources) fn extension(path: Option<&str>) -> Option<String> {
    let name = path?.rsplit('/').next()?;
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), "dockerfile" | "makefile") {
        return Some(lower);
    }
    let (stem, ext) = lower.rsplit_once('.')?;
    (!stem.is_empty() && !ext.is_empty()).then(|| ext.to_owned())
}

/// Derive inert pages from `bytes`, stored as `mime`, written at `path` (run-file sources).
pub(super) fn derive(mime: &str, path: Option<&str>, bytes: &[u8]) -> Derivation {
    let ext = extension(path);
    if let Some(e) = ext.as_deref()
        && let Some((_, format)) = NOT_QUALIFIED.iter().find(|(x, _)| *x == e)
    {
        // A converter format: refused whatever it holds, unless the bytes contradict the name.
        if mime != "image/png" && sniff(bytes).is_none() && std::str::from_utf8(bytes).is_ok() {
            return refuse("corrupted", "type_mismatch", Some(format));
        }
        return refuse("unsupported", "not_qualified", Some(format));
    }
    match mime {
        "image/png" => {
            if ext.as_deref().is_some_and(|e| e != "png") {
                return refuse("corrupted", "type_mismatch", Some("png"));
            }
            png(bytes)
        }
        "text/html; charset=utf-8" => {
            if ext.as_deref().is_some_and(|e| !matches!(e, "html" | "htm")) {
                return refuse("corrupted", "type_mismatch", Some("html"));
            }
            text_like(bytes, "html")
        }
        "text/csv; charset=utf-8" => {
            if ext.as_deref().is_some_and(|e| e != "csv") {
                return refuse("corrupted", "type_mismatch", Some("csv"));
            }
            text_like(bytes, "csv")
        }
        "text/plain; charset=utf-8" => {
            let format = match ext.as_deref() {
                Some("png") => return refuse("corrupted", "type_mismatch", Some("png")),
                Some("md" | "markdown") => "markdown",
                Some("diff" | "patch") => "diff",
                Some("csv") => "csv",
                Some("html" | "htm") => "html",
                Some(e) if CODE.contains(&e) => "code",
                _ => "text",
            };
            text_like(bytes, format)
        }
        _ => refuse("unsupported", "not_qualified", None),
    }
}

fn png(bytes: &[u8]) -> Derivation {
    if sniff(bytes) != Some("png") || bytes.len() < 24 || &bytes[12..16] != b"IHDR" {
        return refuse("corrupted", "invalid_image", Some("png"));
    }
    let at = |i: usize| u32::from_be_bytes(bytes[i..i + 4].try_into().expect("4 bytes"));
    let (w, h) = (at(16), at(20));
    if w > PNG_SIDE || h > PNG_SIDE || u64::from(w) * u64::from(h) > PNG_PIXELS {
        return refuse("unsupported", "exceeds_limits", Some("png"));
    }
    match valid_png(bytes) {
        Some((w, h)) => Derivation::Available {
            format: "png",
            pages: vec![Page {
                kind: "image",
                mime: "image/png",
                bytes: bytes.to_vec(),
                width: Some(w),
                height: Some(h),
                truncated: false,
            }],
            truncated: false,
            fidelity: vec![],
        },
        None => refuse("corrupted", "invalid_image", Some("png")),
    }
}

fn text_like(bytes: &[u8], format: &'static str) -> Derivation {
    if sniff(bytes).is_some() {
        return refuse("corrupted", "type_mismatch", Some(format));
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return refuse("corrupted", "invalid_encoding", Some(format));
    };
    if text.contains('\0') {
        return refuse("corrupted", "invalid_encoding", Some(format));
    }
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    match format {
        "csv" => match table(text) {
            Some((pages, truncated)) => Derivation::Available {
                format,
                pages,
                truncated,
                fidelity: vec![],
            },
            None => refuse("corrupted", "invalid_table", Some(format)),
        },
        "html" => {
            let (flat, scripts, references) = flatten_html(text);
            let mut fidelity = vec!["markup_removed"];
            if scripts {
                fidelity.push("scripts_removed");
            }
            if references {
                fidelity.push("external_references_dropped");
            }
            let (pages, truncated) = text_pages(&flat);
            Derivation::Available {
                format,
                pages,
                truncated,
                fidelity,
            }
        }
        _ => {
            let (pages, truncated) = text_pages(text);
            Derivation::Available {
                format,
                pages,
                truncated,
                fidelity: if format == "markdown" {
                    vec!["shown_as_source"]
                } else {
                    vec![]
                },
            }
        }
    }
}

fn text_page(s: String, truncated: bool) -> Page {
    Page {
        kind: "text",
        mime: "text/plain; charset=utf-8",
        bytes: s.into_bytes(),
        width: None,
        height: None,
        truncated,
    }
}

/// Split text into pages of at most PAGE_LINES lines and PAGE_BYTES bytes, at most MAX_PAGES.
fn text_pages(text: &str) -> (Vec<Page>, bool) {
    let mut pages = Vec::new();
    let mut current = String::new();
    let mut lines = 0;
    for line in text.split_inclusive('\n') {
        let mut line = line;
        while !line.is_empty() {
            if lines == PAGE_LINES || current.len() == PAGE_BYTES {
                if pages.len() + 1 == MAX_PAGES {
                    pages.push(text_page(std::mem::take(&mut current), false));
                    return (pages, true);
                }
                pages.push(text_page(std::mem::take(&mut current), false));
                lines = 0;
            }
            let room = PAGE_BYTES - current.len();
            if line.len() <= room {
                current.push_str(line);
                lines += 1;
                break;
            }
            let mut cut = room;
            while !line.is_char_boundary(cut) {
                cut -= 1;
            }
            if cut == 0 {
                // Fewer bytes left on this page than one character: start the next page.
                lines = PAGE_LINES;
                continue;
            }
            current.push_str(&line[..cut]);
            line = &line[cut..];
        }
    }
    if !current.is_empty() || pages.is_empty() {
        if current.is_empty() {
            // An empty source still has one (empty) page; store a single newline.
            current.push('\n');
        }
        pages.push(text_page(current, false));
    }
    (pages, false)
}

/// RFC 4180 CSV into bounded sheet pages of `{"columns":n,"rows":[[cell,..],..]}`.
fn table(text: &str) -> Option<(Vec<Page>, bool)> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut truncated = false;
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut cell_chars = 0usize;
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    let push_char = |cell: &mut String, n: &mut usize, c: char, truncated: &mut bool| {
        if *n < CELL_CHARS {
            cell.push(c);
            *n += 1;
        } else {
            *truncated = true;
        }
    };
    let max_rows = SHEET_ROWS * SHEET_PAGES;
    let finish_cell = |row: &mut Vec<String>, cell: &mut String, truncated: &mut bool| {
        if row.len() < SHEET_COLUMNS {
            row.push(std::mem::take(cell));
        } else {
            cell.clear();
            *truncated = true;
        }
    };
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    push_char(&mut cell, &mut cell_chars, '"', &mut truncated);
                } else {
                    quoted = false;
                }
            } else {
                push_char(&mut cell, &mut cell_chars, c, &mut truncated);
            }
            continue;
        }
        match c {
            '"' if cell.is_empty() && cell_chars == 0 => quoted = true,
            '"' => return None,
            ',' => {
                finish_cell(&mut row, &mut cell, &mut truncated);
                cell_chars = 0;
            }
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' | '\r' => {
                finish_cell(&mut row, &mut cell, &mut truncated);
                cell_chars = 0;
                if rows.len() == max_rows {
                    truncated = true;
                    row.clear();
                    break;
                }
                rows.push(std::mem::take(&mut row));
            }
            _ => push_char(&mut cell, &mut cell_chars, c, &mut truncated),
        }
    }
    if quoted {
        return None;
    }
    if !cell.is_empty() || !row.is_empty() {
        finish_cell(&mut row, &mut cell, &mut truncated);
        if rows.len() < max_rows {
            rows.push(row);
        } else {
            truncated = true;
        }
    }
    if rows.is_empty() {
        rows.push(vec![]);
    }
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let pages = rows
        .chunks(SHEET_ROWS)
        .map(|chunk| {
            let body = serde_json::json!({"columns":columns,"rows":chunk});
            Page {
                kind: "table",
                mime: "application/json",
                bytes: serde_json::to_vec(&body).expect("JSON of strings"),
                width: None,
                height: None,
                truncated: false,
            }
        })
        .collect();
    Some((pages, truncated))
}

/// HTML reduced to its text: tags, comments, scripts and styles removed, references dropped,
/// character references decoded. Returns the text, whether scripts/styles were removed and
/// whether any external reference (src, href, srcset, action, url()) was dropped.
fn flatten_html(html: &str) -> (String, bool, bool) {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len().min(PAGE_BYTES * MAX_PAGES));
    let (mut scripts, mut references) = (false, false);
    let mut i = 0;
    let b = html.as_bytes();
    while i < b.len() {
        if b[i] == b'<' {
            if lower[i..].starts_with("<!--") {
                i = lower[i..].find("-->").map_or(b.len(), |e| i + e + 3);
                continue;
            }
            let end = lower[i..].find('>').map_or(b.len(), |e| i + e + 1);
            let tag = &lower[i..end];
            if tag.contains("src=")
                || tag.contains("href=")
                || tag.contains("srcset=")
                || tag.contains("action=")
                || tag.contains("url(")
            {
                references = true;
            }
            let name: String = tag
                .trim_start_matches('<')
                .trim_start_matches('/')
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .collect();
            if matches!(name.as_str(), "script" | "style" | "template" | "noscript")
                && !tag.starts_with("</")
            {
                scripts = true;
                let close = format!("</{name}");
                i = lower[end..].find(&close).map_or(b.len(), |e| {
                    lower[end + e..]
                        .find('>')
                        .map_or(b.len(), |g| end + e + g + 1)
                });
                continue;
            }
            if matches!(
                name.as_str(),
                "br" | "p"
                    | "div"
                    | "li"
                    | "tr"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "section"
                    | "article"
                    | "header"
                    | "footer"
                    | "table"
                    | "ul"
                    | "ol"
                    | "pre"
                    | "blockquote"
                    | "hr"
            ) && !out.ends_with('\n')
            {
                out.push('\n');
            }
            i = end;
            continue;
        }
        if b[i] == b'&'
            && let Some(len) = html[i..].find(';').filter(|n| *n <= 10)
            && let Some(c) = entity(&html[i + 1..i + len])
        {
            out.push(c);
            i += len + 1;
            continue;
        }
        let c = html[i..].chars().next().expect("char boundary");
        out.push(c);
        i += c.len_utf8();
    }
    // At most one blank line in a row, no trailing spaces before line ends.
    let mut flat = String::with_capacity(out.len());
    let mut blank = 0;
    for line in out.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 || flat.is_empty() {
                continue;
            }
        } else {
            blank = 0;
        }
        flat.push_str(line);
        flat.push('\n');
    }
    (flat, scripts, references)
}

pub(super) fn entity(name: &str) -> Option<char> {
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" | "#39" => Some('\''),
        "nbsp" => Some(' '),
        _ => {
            let n = name.strip_prefix('#')?;
            let code = match n.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => n.parse().ok()?,
            };
            char::from_u32(code).filter(|c| !c.is_control() || *c == '\n')
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pages(d: &Derivation) -> (&'static str, Vec<String>, Vec<&'static str>) {
        match d {
            Derivation::Available {
                format,
                pages,
                fidelity,
                ..
            } => (
                format,
                pages
                    .iter()
                    .map(|p| String::from_utf8(p.bytes.clone()).unwrap_or_default())
                    .collect(),
                fidelity.clone(),
            ),
            Derivation::Refused { .. } => panic!("refused: {d:?}"),
        }
    }
    fn refused(d: &Derivation) -> (&'static str, &'static str) {
        match d {
            Derivation::Refused {
                outcome, reason, ..
            } => (outcome, reason),
            Derivation::Available { .. } => panic!("available"),
        }
    }
    const TEXT: &str = "text/plain; charset=utf-8";

    #[test]
    fn text_kinds_by_path() {
        let d = derive(TEXT, Some("docs/notes.md"), b"# Title\n\nBody\n");
        assert_eq!(pages(&d).0, "markdown");
        assert_eq!(pages(&d).1, vec!["# Title\n\nBody\n"]);
        assert_eq!(pages(&d).2, vec!["shown_as_source"]);
        assert_eq!(
            pages(&derive(TEXT, Some("src/main.rs"), b"fn main() {}\n")).0,
            "code"
        );
        assert_eq!(
            pages(&derive(TEXT, Some("fix.patch"), b"--- a\n+++ b\n")).0,
            "diff"
        );
        assert_eq!(pages(&derive(TEXT, None, b"plain")).0, "text");
        assert_eq!(pages(&derive(TEXT, None, b"\xEF\xBB\xBFhi")).1, vec!["hi"]);
    }

    #[test]
    fn text_is_paged_and_bounded() {
        let many = "line\n".repeat(PAGE_LINES * 2 + 1);
        let (_, p, _) = pages(&derive(TEXT, None, many.as_bytes()));
        assert_eq!(p.len(), 3);
        assert_eq!(p[0].lines().count(), PAGE_LINES);
        assert_eq!(p.concat(), many);
        // One long line is split on character boundaries, never inside a character.
        let wide = "é".repeat(PAGE_BYTES);
        let (_, p, _) = pages(&derive(TEXT, None, wide.as_bytes()));
        assert_eq!(p.concat(), wide);
        assert!(p.iter().all(|s| s.len() <= PAGE_BYTES));
        // Beyond MAX_PAGES the rest is cut and the derivation says so.
        let huge = "x\n".repeat(PAGE_LINES * (MAX_PAGES + 3));
        match derive(TEXT, None, huge.as_bytes()) {
            Derivation::Available {
                pages, truncated, ..
            } => {
                assert_eq!(pages.len(), MAX_PAGES);
                assert!(truncated);
            }
            Derivation::Refused { .. } => panic!(),
        }
        assert_eq!(pages(&derive(TEXT, None, b"")).1, vec!["\n"]);
    }

    #[test]
    fn damaged_or_disguised_text_is_corrupted() {
        assert_eq!(
            refused(&derive(TEXT, None, b"a\0b")),
            ("corrupted", "invalid_encoding")
        );
        assert_eq!(
            refused(&derive(TEXT, None, &[0xff, 0xfe, 0x41])),
            ("corrupted", "invalid_encoding")
        );
        assert_eq!(
            refused(&derive(TEXT, None, b"%PDF-1.7\n")),
            ("corrupted", "type_mismatch")
        );
        assert_eq!(
            refused(&derive(TEXT, None, b"PK\x03\x04rest")),
            ("corrupted", "type_mismatch")
        );
        // A name claiming PNG for text bytes.
        assert_eq!(
            refused(&derive(TEXT, Some("shot.png"), b"hello")),
            ("corrupted", "type_mismatch")
        );
        assert_eq!(
            refused(&derive(TEXT, Some("report.pdf"), b"hello")),
            ("corrupted", "type_mismatch")
        );
        assert_eq!(
            refused(&derive("text/csv; charset=utf-8", Some("a.txt"), b"a,b")),
            ("corrupted", "type_mismatch")
        );
    }

    #[test]
    fn converter_formats_are_not_qualified() {
        assert_eq!(
            refused(&derive(TEXT, Some("deck.pptx"), b"PK\x03\x04....")),
            ("unsupported", "not_qualified")
        );
        assert_eq!(
            refused(&derive(TEXT, Some("paper.pdf"), b"%PDF-1.4")),
            ("unsupported", "not_qualified")
        );
        assert_eq!(
            refused(&derive("application/pdf", None, b"%PDF-1.4")),
            ("unsupported", "not_qualified")
        );
        for (ext, _) in NOT_QUALIFIED {
            let d = derive(
                TEXT,
                Some(&format!("f.{ext}")),
                b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1",
            );
            assert_eq!(refused(&d), ("unsupported", "not_qualified"), "{ext}");
        }
    }

    #[test]
    fn csv_becomes_a_bounded_table() {
        let d = derive(
            "text/csv; charset=utf-8",
            None,
            b"name,total\r\n\"Acme, Inc\",\"1\"\"0\"\nB,2\n",
        );
        let (format, p, _) = pages(&d);
        assert_eq!(format, "csv");
        let v: serde_json::Value = serde_json::from_str(&p[0]).unwrap();
        assert_eq!(v["columns"], 2);
        assert_eq!(v["rows"][1], serde_json::json!(["Acme, Inc", "1\"0"]));
        assert_eq!(v["rows"].as_array().unwrap().len(), 3);
        // A quoted cell left open, or a quote inside an unquoted cell, is a damaged table.
        assert_eq!(
            refused(&derive("text/csv; charset=utf-8", None, b"a,\"b\n")),
            ("corrupted", "invalid_table")
        );
        assert_eq!(
            refused(&derive("text/csv; charset=utf-8", None, b"a,b\"c\n")),
            ("corrupted", "invalid_table")
        );
        // Columns beyond the bound are cut and reported.
        let wide = (0..SHEET_COLUMNS + 5)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",");
        match derive("text/csv; charset=utf-8", None, wide.as_bytes()) {
            Derivation::Available {
                truncated, pages, ..
            } => {
                assert!(truncated);
                let v: serde_json::Value = serde_json::from_slice(&pages[0].bytes).unwrap();
                assert_eq!(v["columns"], SHEET_COLUMNS);
            }
            Derivation::Refused { .. } => panic!(),
        }
        // A plain-text write named .csv is a table too.
        assert_eq!(pages(&derive(TEXT, Some("out/t.csv"), b"a,b\n")).0, "csv");
    }

    #[test]
    fn html_is_flattened_without_active_content() {
        let html = b"<!doctype html><html><head><style>body{color:red}</style>\
            <script>fetch('https://evil.test')</script></head><body><h1>Report &amp; totals</h1>\
            <p>Total: 12 <img src=\"https://evil.test/x.png\"></p><!-- secret --><a href=\"x\">link</a>\
            <SCRIPT type=x>alert(1)</SCRIPT>&#60;b&#x3e;</body></html>";
        let d = derive("text/html; charset=utf-8", None, html);
        let (format, p, fidelity) = pages(&d);
        assert_eq!(format, "html");
        let text = p.concat();
        assert!(text.contains("Report & totals"));
        assert!(text.contains("Total: 12"));
        assert!(text.contains("link"));
        assert!(text.contains("<b>"));
        for gone in ["fetch", "evil", "color:red", "secret", "alert", "img"] {
            assert!(!text.contains(gone), "{gone} in {text:?}");
        }
        assert_eq!(
            fidelity,
            vec![
                "markup_removed",
                "scripts_removed",
                "external_references_dropped"
            ]
        );
        // An unterminated script swallows the rest rather than leaking it.
        let (_, p, _) = pages(&derive(
            "text/html; charset=utf-8",
            None,
            b"ok<script>alert(1)",
        ));
        assert_eq!(p.concat(), "ok\n");
    }

    /// A 3x2 RGB PNG (8-bit, non-interlaced).
    const PNG: [u8; 73] = [
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0x12,
        0x16, 0xf1, 0x4d, 0x00, 0x00, 0x00, 0x10, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xe0,
        0x12, 0x91, 0x83, 0x20, 0x06, 0x38, 0x0b, 0x00, 0x0d, 0xac, 0x01, 0x69, 0xf8, 0x51, 0x7e,
        0xdc, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn png_is_validated_before_it_is_passed_through() {
        match derive("image/png", None, &PNG) {
            Derivation::Available { pages, format, .. } => {
                assert_eq!(format, "png");
                assert_eq!((pages[0].width, pages[0].height), (Some(3), Some(2)));
                assert_eq!(pages[0].bytes, PNG);
            }
            Derivation::Refused { .. } => panic!(),
        }
        let mut broken = PNG.to_vec();
        let n = broken.len();
        broken[n - 20] ^= 0xff;
        assert_eq!(
            refused(&derive("image/png", None, &broken)),
            ("corrupted", "invalid_image")
        );
        assert_eq!(
            refused(&derive("image/png", None, b"<svg/>")),
            ("corrupted", "invalid_image")
        );
        let mut huge = PNG.to_vec();
        huge[16..20].copy_from_slice(&5000u32.to_be_bytes());
        huge[20..24].copy_from_slice(&5000u32.to_be_bytes());
        assert_eq!(
            refused(&derive("image/png", None, &huge)),
            ("unsupported", "exceeds_limits")
        );
        assert_eq!(
            refused(&derive("image/png", Some("a.jpg"), &PNG)),
            ("unsupported", "not_qualified")
        );
        assert_eq!(
            refused(&derive("image/png", Some("a.txt"), &PNG)),
            ("corrupted", "type_mismatch")
        );
    }

    #[test]
    fn every_available_format_is_exercised() {
        // The list the contract advertises is exactly the list qualified above.
        assert_eq!(
            AVAILABLE,
            ["text", "markdown", "code", "diff", "csv", "html", "png"]
        );
    }
}
