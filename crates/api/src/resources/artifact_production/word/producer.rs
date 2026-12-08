//! The Word producer (ADR-0238 addendum): the request, an optional text source and an optional
//! DOCX template in; one native `.docx` out.
//!
//! The package is composed here as WordprocessingML text and zipped with the `zip` crate at a fixed
//! timestamp, so the same request over the same pinned bytes yields the same digest. A document has
//! a Title paragraph, then each section's heading (Heading1-3, bookmarked by its stable id), its
//! paragraphs (the request's, then the source's), its table (a bold header row repeated on each
//! page, explicit borders) and, for a form, one labelled content control per field, tagged with the
//! field's stable id. Nothing is protected or locked: text, cells and controls stay editable.
//!
//! Source rule (the validator implements it separately): UTF-8, no control characters but tab, CR
//! and LF; a heading line is 1-6 `#`, whitespace, then text (a closing `#` run is dropped); under a
//! heading, each run of non-blank lines is one paragraph, its lines trimmed and joined by a space,
//! whitespace runs collapsed. Text before the first heading is not addressable.
use super::{Field, FieldType, Limits, Spec};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::{Read as _, Write as _};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::resources) struct Refusal {
    pub reason: &'static str,
    pub detail: String,
}

fn refuse(reason: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal {
        reason,
        detail: detail.into(),
    }
}

/// What a screened template contributes.
#[derive(Debug, Clone)]
pub(in crate::resources) struct TemplateInfo {
    pub styles: Vec<u8>,
    pub numbering: Option<Vec<u8>>,
    pub style_ids: BTreeSet<String>,
    /// Parts carried into the output.
    pub carried: Vec<&'static str>,
    /// Template content not carried (each a stated loss).
    pub dropped: Vec<&'static str>,
}

pub(in crate::resources) struct Produced {
    pub docx: Vec<u8>,
    pub losses: Vec<&'static str>,
    pub inventory: Value,
}

const ENTRIES_MAX: usize = 300;
const ENTRY_BYTES_MAX: u64 = 16 * 1024 * 1024;
const TOTAL_BYTES_MAX: u64 = 64 * 1024 * 1024;
const RATIO_MAX: u64 = 200;

/// Screen a DOCX template: bounded, no macro or active content, nothing linked outside, and a
/// styles part to carry. Refusals: `template_unsupported`, `exceeds_limits`, `macro_bearing`,
/// `external_link`.
pub(in crate::resources) fn screen_template(bytes: &[u8]) -> Result<TemplateInfo, Refusal> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))
        .map_err(|_| refuse("template_unsupported", "The template is not a readable DOCX package."))?;
    if zip.len() > ENTRIES_MAX {
        return Err(refuse("exceeds_limits", "The template package has too many parts."));
    }
    let mut parts: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut f = zip
            .by_index(i)
            .map_err(|_| refuse("template_unsupported", "A part of the template is unreadable."))?;
        let name = f.name().map_err(|_| refuse("template_unsupported", "A template part has no readable name."))?.into_owned();
        if name.starts_with('/') || name.contains('\\') || name.split('/').any(|p| p == "..") {
            return Err(refuse("template_unsupported", format!("The template has an unsafe part name “{name}”.")));
        }
        let lower = name.to_ascii_lowercase();
        if lower.ends_with("vbaproject.bin") || lower.contains("vbadata") || lower.contains("activex") {
            return Err(refuse("macro_bearing", "The template carries a macro project or active content."));
        }
        if lower.contains("/embeddings/") {
            return Err(refuse("macro_bearing", "The template embeds an object; embedded objects are not accepted."));
        }
        let size = f.size();
        if size > ENTRY_BYTES_MAX || size > f.compressed_size().max(1).saturating_mul(RATIO_MAX).max(64 * 1024) {
            return Err(refuse("exceeds_limits", format!("The template part “{name}” expands too far.")));
        }
        total += size;
        if total > TOTAL_BYTES_MAX {
            return Err(refuse("exceeds_limits", "The template expands past its bound."));
        }
        if f.is_dir() {
            continue;
        }
        let mut buf = Vec::new();
        (&mut f)
            .take(size + 1)
            .read_to_end(&mut buf)
            .map_err(|_| refuse("template_unsupported", format!("The template part “{name}” is damaged.")))?;
        if buf.len() as u64 != size {
            return Err(refuse("template_unsupported", format!("The template part “{name}” misstates its size.")));
        }
        parts.push((name, buf));
    }
    let get = |n: &str| parts.iter().find(|(p, _)| p == n).map(|(_, b)| b.clone());
    let types = String::from_utf8(get("[Content_Types].xml").unwrap_or_default())
        .map_err(|_| refuse("template_unsupported", "The template's content types are not UTF-8."))?;
    if types.to_ascii_lowercase().contains("macroenabled") {
        return Err(refuse("macro_bearing", "The template declares a macro-enabled type."));
    }
    if !(types.contains("wordprocessingml.document.main+xml") || types.contains("wordprocessingml.template.main+xml")) {
        return Err(refuse("template_unsupported", "The template is not a Word document package."));
    }
    for (name, b) in &parts {
        if !name.ends_with(".rels") {
            continue;
        }
        let rels = String::from_utf8_lossy(b).to_ascii_lowercase();
        let compact: String = rels.chars().filter(|c| !c.is_whitespace()).collect();
        if compact.contains("targetmode=\"external\"") || compact.contains("targetmode='external'") {
            return Err(refuse("external_link", format!("A relationship in {name} points outside the template.")));
        }
        if rels.contains("/attachedtemplate\"") || rels.contains("/altchunk\"") || rels.contains("/oleobject\"") || rels.contains("/control\"") {
            return Err(refuse("external_link", format!("{name} attaches a template, chunk or object from elsewhere.")));
        }
    }
    let styles = get("word/styles.xml").ok_or_else(|| refuse("template_unsupported", "The template has no styles to carry."))?;
    let text = std::str::from_utf8(&styles).map_err(|_| refuse("template_unsupported", "The template's styles are not UTF-8."))?;
    if text.contains("<!DOCTYPE") || text.contains("<!ENTITY") {
        return Err(refuse("template_unsupported", "The template's styles declare a document type."));
    }
    let mut style_ids = BTreeSet::new();
    for chunk in text.split("w:styleId=").skip(1) {
        let q = chunk.chars().next().unwrap_or('"');
        if let Some(end) = chunk[1..].find(q) {
            style_ids.insert(chunk[1..1 + end].to_owned());
        }
    }
    let numbering = get("word/numbering.xml");
    let document = String::from_utf8_lossy(&get("word/document.xml").unwrap_or_default()).into_owned();
    let mut carried = vec!["styles"];
    if numbering.is_some() {
        carried.push("numbering");
    }
    let mut dropped = vec!["template_body_replaced"];
    if parts.iter().any(|(n, _)| n.starts_with("word/header") || n.starts_with("word/footer")) {
        dropped.push("template_headers_footers_dropped");
    }
    if parts.iter().any(|(n, _)| n.starts_with("word/theme/")) {
        dropped.push("template_theme_dropped");
    }
    if document.contains("<w:sectPr") {
        dropped.push("template_page_setup_dropped");
    }
    Ok(TemplateInfo {
        styles,
        numbering,
        style_ids,
        carried,
        dropped,
    })
}

/// The template defines every paragraph style the request uses.
pub(in crate::resources) fn fits(t: &TemplateInfo, spec: &Spec) -> Result<(), Refusal> {
    let mut want = vec!["Title".to_owned()];
    for s in &spec.sections {
        want.push(format!("Heading{}", s.level));
    }
    for w in want {
        if !t.style_ids.contains(&w) {
            return Err(refuse("template_unsupported", format!("The template defines no “{w}” style.")));
        }
    }
    Ok(())
}

/// Every loss the output states for this request (deterministic: shown in the preview).
pub(in crate::resources) fn losses(spec: &Spec, template: Option<&TemplateInfo>) -> Vec<&'static str> {
    let mut out = Vec::new();
    if spec.fields.iter().any(|f| f.required) {
        out.push("required_not_enforced");
    }
    if spec.fields.iter().any(|f| f.max_length.is_some()) {
        out.push("max_length_not_enforced");
    }
    if let Some(t) = template {
        out.extend(t.dropped.iter().copied());
    }
    out
}

/// The headings and paragraphs of a text source (see the module docs). Refusals:
/// `macro_bearing`, `unsupported_input`, `invalid_encoding`.
pub(in crate::resources) fn source_sections(bytes: &[u8], mime: &str) -> Result<Vec<(String, Vec<String>)>, Refusal> {
    if bytes.starts_with(b"PK\x03\x04") {
        if bytes.windows(10).any(|w| w.eq_ignore_ascii_case(b"vbaproject")) {
            return Err(refuse("macro_bearing", "The input is an archive carrying a macro project."));
        }
        return Err(refuse("unsupported_input", "The input is an archive, not a text source or a DOCX template."));
    }
    if !(mime.starts_with("text/plain") || mime.starts_with("text/markdown")) {
        return Err(refuse("unsupported_input", format!("A {mime} input is neither a text source nor a DOCX template.")));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| refuse("invalid_encoding", "The source is not UTF-8 text."))?;
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    if text.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n')) {
        return Err(refuse("invalid_encoding", "The source contains control characters."));
    }
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    let mut para: Vec<String> = Vec::new();
    let flush = |out: &mut Vec<(String, Vec<String>)>, para: &mut Vec<String>| {
        if let Some(last) = out.last_mut() {
            if !para.is_empty() {
                let joined = para.join(" ");
                last.1.push(joined.split_whitespace().collect::<Vec<_>>().join(" "));
            }
        }
        para.clear();
    };
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(h) = heading(line) {
            flush(&mut out, &mut para);
            out.push((h, Vec::new()));
        } else if line.trim().is_empty() {
            flush(&mut out, &mut para);
        } else {
            para.push(line.trim().to_owned());
        }
    }
    flush(&mut out, &mut para);
    Ok(out)
}

fn heading(line: &str) -> Option<String> {
    let hashes = line.bytes().take_while(|b| *b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &line[hashes..];
    if !rest.starts_with([' ', '\t']) {
        return None;
    }
    let mut t = rest.trim();
    let closing = t.trim_end_matches('#');
    if closing.len() < t.len() && (closing.is_empty() || closing.ends_with([' ', '\t'])) {
        t = closing.trim_end();
    }
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    (!t.is_empty()).then_some(t)
}

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&apos;"),
            _ => o.push(c),
        }
    }
    o
}

const NS: &str = concat!(
    "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" ",
    "xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" ",
    "xmlns:w14=\"http://schemas.microsoft.com/office/word/2010/wordml\" ",
    "xmlns:mc=\"http://schemas.openxmlformats.org/markup-compatibility/2006\" mc:Ignorable=\"w14\""
);

fn run(text: &str, bold: bool) -> String {
    let rpr = if bold { "<w:rPr><w:b/></w:rPr>" } else { "" };
    format!("<w:r>{rpr}<w:t xml:space=\"preserve\">{}</w:t></w:r>", esc(text))
}

fn styled(style: &str, inner: &str) -> String {
    format!("<w:p><w:pPr><w:pStyle w:val=\"{style}\"/></w:pPr>{inner}</w:p>")
}

/// One content control for a field, inside its labelled paragraph.
fn control(f: &Field, id: usize) -> String {
    let value = f.default.clone().unwrap_or_default();
    let (kind, content) = match f.kind {
        FieldType::Text => ("<w:text/>".to_owned(), run(&value, false)),
        FieldType::Multiline => ("<w:text w:multiLine=\"1\"/>".to_owned(), run(&value, false)),
        FieldType::Date => {
            let full = if value.is_empty() { String::new() } else { format!(" w:fullDate=\"{value}T00:00:00Z\"") };
            (
                format!(
                    "<w:date{full}><w:dateFormat w:val=\"yyyy-MM-dd\"/><w:lid w:val=\"en-US\"/><w:storeMappedDataAs w:val=\"dateTime\"/><w:calendar w:val=\"gregorian\"/></w:date>"
                ),
                run(&value, false),
            )
        }
        FieldType::Dropdown => {
            let items: String = f
                .options
                .iter()
                .map(|o| format!("<w:listItem w:displayText=\"{0}\" w:value=\"{0}\"/>", esc(o)))
                .collect();
            (format!("<w:dropDownList>{items}</w:dropDownList>"), run(&value, false))
        }
        FieldType::Checkbox => {
            let on = value == "true";
            (
                format!(
                    "<w14:checkbox><w14:checked w14:val=\"{}\"/><w14:checkedState w14:val=\"2612\" w14:font=\"MS Gothic\"/><w14:uncheckedState w14:val=\"2610\" w14:font=\"MS Gothic\"/></w14:checkbox>",
                    u8::from(on)
                ),
                format!(
                    "<w:r><w:rPr><w:rFonts w:ascii=\"MS Gothic\" w:eastAsia=\"MS Gothic\" w:hAnsi=\"MS Gothic\"/></w:rPr><w:t>{}</w:t></w:r>",
                    if on { '\u{2612}' } else { '\u{2610}' }
                ),
            )
        }
    };
    let label = if f.required { format!("{} (required): ", f.label) } else { format!("{}: ", f.label) };
    format!(
        "<w:p>{}<w:sdt><w:sdtPr><w:alias w:val=\"{}\"/><w:tag w:val=\"{}\"/><w:id w:val=\"{}\"/>{kind}</w:sdtPr><w:sdtContent>{content}</w:sdtContent></w:sdt></w:p>",
        run(&label, false),
        esc(&f.label),
        esc(&f.id),
        1000 + id,
    )
}

fn table(t: &super::Table) -> String {
    let width = 9000 / t.columns.len().max(1);
    let border = |side: &str| format!("<w:{side} w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"auto\"/>");
    let borders: String = ["top", "left", "bottom", "right", "insideH", "insideV"].iter().map(|s| border(s)).collect();
    let cell = |text: &str, bold: bool| {
        let p = if text.is_empty() { "<w:p/>".to_owned() } else { format!("<w:p>{}</w:p>", run(text, bold)) };
        format!("<w:tc><w:tcPr><w:tcW w:w=\"{width}\" w:type=\"dxa\"/></w:tcPr>{p}</w:tc>")
    };
    let mut o = format!(
        "<w:tbl><w:tblPr><w:tblW w:w=\"0\" w:type=\"auto\"/><w:tblBorders>{borders}</w:tblBorders><w:tblLook w:val=\"04A0\" w:firstRow=\"1\" w:lastRow=\"0\" w:firstColumn=\"0\" w:lastColumn=\"0\" w:noHBand=\"0\" w:noVBand=\"1\"/></w:tblPr><w:tblGrid>{}</w:tblGrid>",
        t.columns.iter().map(|_| format!("<w:gridCol w:w=\"{width}\"/>")).collect::<String>()
    );
    o.push_str("<w:tr><w:trPr><w:tblHeader/></w:trPr>");
    for c in &t.columns {
        o.push_str(&cell(c, true));
    }
    o.push_str("</w:tr>");
    for r in &t.rows {
        o.push_str("<w:tr>");
        for c in r {
            o.push_str(&cell(c, false));
        }
        o.push_str("</w:tr>");
    }
    o.push_str("</w:tbl>");
    o
}

const DEFAULT_STYLES: &str = concat!(
    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
    "<w:styles xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">",
    "<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii=\"Calibri\" w:hAnsi=\"Calibri\" w:eastAsia=\"Calibri\" w:cs=\"Calibri\"/><w:sz w:val=\"22\"/><w:szCs w:val=\"22\"/><w:lang w:val=\"en-US\"/></w:rPr></w:rPrDefault>",
    "<w:pPrDefault><w:pPr><w:spacing w:after=\"160\" w:line=\"259\" w:lineRule=\"auto\"/></w:pPr></w:pPrDefault></w:docDefaults>",
    "<w:style w:type=\"paragraph\" w:default=\"1\" w:styleId=\"Normal\"><w:name w:val=\"Normal\"/><w:qFormat/></w:style>",
    "<w:style w:type=\"paragraph\" w:styleId=\"Title\"><w:name w:val=\"Title\"/><w:basedOn w:val=\"Normal\"/><w:next w:val=\"Normal\"/><w:qFormat/><w:pPr><w:spacing w:after=\"240\"/></w:pPr><w:rPr><w:sz w:val=\"48\"/><w:szCs w:val=\"48\"/></w:rPr></w:style>",
    "<w:style w:type=\"paragraph\" w:styleId=\"Heading1\"><w:name w:val=\"heading 1\"/><w:basedOn w:val=\"Normal\"/><w:next w:val=\"Normal\"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before=\"240\" w:after=\"80\"/><w:outlineLvl w:val=\"0\"/></w:pPr><w:rPr><w:b/><w:sz w:val=\"32\"/><w:szCs w:val=\"32\"/></w:rPr></w:style>",
    "<w:style w:type=\"paragraph\" w:styleId=\"Heading2\"><w:name w:val=\"heading 2\"/><w:basedOn w:val=\"Normal\"/><w:next w:val=\"Normal\"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before=\"200\" w:after=\"80\"/><w:outlineLvl w:val=\"1\"/></w:pPr><w:rPr><w:b/><w:sz w:val=\"28\"/><w:szCs w:val=\"28\"/></w:rPr></w:style>",
    "<w:style w:type=\"paragraph\" w:styleId=\"Heading3\"><w:name w:val=\"heading 3\"/><w:basedOn w:val=\"Normal\"/><w:next w:val=\"Normal\"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before=\"160\" w:after=\"40\"/><w:outlineLvl w:val=\"2\"/></w:pPr><w:rPr><w:b/><w:sz w:val=\"24\"/><w:szCs w:val=\"24\"/></w:rPr></w:style>",
    "</w:styles>"
);

const SETTINGS: &str = concat!(
    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
    "<w:settings xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">",
    "<w:defaultTabStop w:val=\"720\"/><w:characterSpacingControl w:val=\"doNotCompress\"/>",
    "<w:compat><w:compatSetting w:name=\"compatibilityMode\" w:uri=\"http://schemas.microsoft.com/office/word\" w:val=\"15\"/></w:compat>",
    "</w:settings>"
);

/// The document part for the request and the source's sections.
fn document(spec: &Spec, source: &[(String, Vec<String>)]) -> (String, usize) {
    let mut body = styled("Title", &run(&spec.title, false));
    let mut paragraphs = 0;
    let mut controls = 0;
    for (i, s) in spec.sections.iter().enumerate() {
        body.push_str(&format!(
            "<w:p><w:pPr><w:pStyle w:val=\"Heading{}\"/></w:pPr><w:bookmarkStart w:id=\"{i}\" w:name=\"sec_{}\"/>{}<w:bookmarkEnd w:id=\"{i}\"/></w:p>",
            s.level,
            s.id,
            run(&s.heading, false)
        ));
        let taken = s
            .from_source
            .as_ref()
            .and_then(|h| source.iter().find(|(x, _)| x == h))
            .map(|(_, p)| p.as_slice())
            .unwrap_or(&[]);
        for p in s.paragraphs.iter().chain(taken) {
            body.push_str(&format!("<w:p>{}</w:p>", run(p, false)));
            paragraphs += 1;
        }
        if let Some(t) = &s.table {
            body.push_str(&table(t));
            // A table is always followed by a paragraph (Word requires one before the section end).
            body.push_str("<w:p/>");
        }
        for f in spec.fields.iter().filter(|f| f.section == s.id) {
            body.push_str(&control(f, controls));
            controls += 1;
        }
    }
    body.push_str("<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1440\" w:right=\"1440\" w:bottom=\"1440\" w:left=\"1440\" w:header=\"708\" w:footer=\"708\" w:gutter=\"0\"/></w:sectPr>");
    (
        format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document {NS}><w:body>{body}</w:body></w:document>"),
        paragraphs,
    )
}

fn package(spec: &Spec, document_xml: &str, template: Option<&TemplateInfo>) -> Result<Vec<u8>, zip::result::ZipError> {
    let numbering = template.and_then(|t| t.numbering.as_deref());
    let styles: &[u8] = template.map_or(DEFAULT_STYLES.as_bytes(), |t| &t.styles);
    let mut types = String::from(concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
        "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">",
        "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>",
        "<Default Extension=\"xml\" ContentType=\"application/xml\"/>",
        "<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>",
        "<Override PartName=\"/word/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml\"/>",
        "<Override PartName=\"/word/settings.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml\"/>",
        "<Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>"
    ));
    if numbering.is_some() {
        types.push_str("<Override PartName=\"/word/numbering.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml\"/>");
    }
    types.push_str("</Types>");
    let root_rels = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>",
        "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/>",
        "</Relationships>"
    );
    let mut doc_rels = String::from(concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>",
        "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings\" Target=\"settings.xml\"/>"
    ));
    if numbering.is_some() {
        doc_rels.push_str("<Relationship Id=\"rId3\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering\" Target=\"numbering.xml\"/>");
    }
    doc_rels.push_str("</Relationships>");
    let core = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>{}</dc:title><dc:creator>{}</dc:creator></cp:coreProperties>",
        esc(&spec.title),
        super::PRODUCER_BUILD
    );
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut cursor);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .last_modified_time(zip::DateTime::default())
            .unix_permissions(0o644);
        let mut put = |name: &str, bytes: &[u8]| -> Result<(), zip::result::ZipError> {
            zip.start_file(name, opts)?;
            zip.write_all(bytes)?;
            Ok(())
        };
        put("[Content_Types].xml", types.as_bytes())?;
        put("_rels/.rels", root_rels.as_bytes())?;
        put("docProps/core.xml", core.as_bytes())?;
        put("word/document.xml", document_xml.as_bytes())?;
        put("word/_rels/document.xml.rels", doc_rels.as_bytes())?;
        put("word/styles.xml", styles)?;
        put("word/settings.xml", SETTINGS.as_bytes())?;
        if let Some(n) = numbering {
            put("word/numbering.xml", n)?;
        }
        zip.finish()?;
    }
    Ok(cursor.into_inner())
}

/// Produce the package. Refusals carry a failure reason (`template_unsupported`,
/// `missing_section`, `exceeds_limits`, `producer_error`, and the screening reasons).
pub(in crate::resources) fn produce(
    spec: &Spec,
    template: Option<&[u8]>,
    source: Option<(&[u8], &str)>,
    limits: &Limits,
) -> Result<Produced, Refusal> {
    let template = template.map(screen_template).transpose()?;
    if let Some(t) = &template {
        fits(t, spec)?;
    }
    let sections = match source {
        Some((b, mime)) => source_sections(b, mime)?,
        None => Vec::new(),
    };
    for s in &spec.sections {
        if let Some(h) = &s.from_source {
            match sections.iter().find(|(x, _)| x == h) {
                None => return Err(refuse("missing_section", format!("The source has no heading “{h}”."))),
                Some((_, p)) if p.len() > super::SOURCE_PARAGRAPHS_MAX => {
                    return Err(refuse("exceeds_limits", format!("“{h}” has more than {} paragraphs.", super::SOURCE_PARAGRAPHS_MAX)));
                }
                Some(_) => {}
            }
        }
    }
    let (xml, paragraphs) = document(spec, &sections);
    let docx = package(spec, &xml, template.as_ref())
        .map_err(|e| refuse("producer_error", format!("The package could not be written: {e}")))?;
    if docx.len() > limits.max_output_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The document is {} bytes, over the {}-byte output limit.", docx.len(), limits.max_output_bytes),
        ));
    }
    let inventory = json!({
        "role": spec.kind.role(),
        "sections": spec.sections.len(),
        "paragraphs": paragraphs,
        "tables": spec.sections.iter().filter(|s| s.table.is_some()).count(),
        "fields": spec.fields.iter().map(|f| json!({"id":f.id,"label":f.label,"type":f.kind.name(),
            "required":f.required,"sectionId":f.section})).collect::<Vec<_>>(),
    });
    Ok(Produced {
        docx,
        losses: losses(spec, template.as_ref()),
        inventory,
    })
}

#[cfg(test)]
pub(in crate::resources) mod tests {
    use super::super::{DocKind, Section, Table};
    use super::*;

    pub(in crate::resources) fn form() -> Spec {
        Spec {
            kind: DocKind::Form,
            title: "Supplier intake & review".into(),
            sections: vec![
                Section {
                    id: "summary".into(),
                    heading: "Summary".into(),
                    level: 1,
                    paragraphs: vec!["Prepared for <review>.".into()],
                    from_source: Some("Background".into()),
                    table: Some(Table {
                        columns: vec!["Item".into(), "Cost".into()],
                        rows: vec![vec!["Desk".into(), "120".into()], vec!["Chair".into(), String::new()]],
                    }),
                },
                Section {
                    id: "contact".into(),
                    heading: "Contact".into(),
                    level: 2,
                    paragraphs: vec![],
                    from_source: None,
                    table: None,
                },
            ],
            fields: vec![
                Field {
                    id: "name".into(),
                    label: "Name".into(),
                    kind: FieldType::Text,
                    required: true,
                    default: None,
                    options: vec![],
                    max_length: Some(80),
                    section: "contact".into(),
                },
                Field {
                    id: "plan".into(),
                    label: "Plan".into(),
                    kind: FieldType::Dropdown,
                    required: false,
                    default: Some("Pro".into()),
                    options: vec!["Basic".into(), "Pro".into()],
                    max_length: None,
                    section: "contact".into(),
                },
                Field {
                    id: "agree".into(),
                    label: "Agree".into(),
                    kind: FieldType::Checkbox,
                    required: true,
                    default: Some("false".into()),
                    options: vec![],
                    max_length: None,
                    section: "contact".into(),
                },
                Field {
                    id: "start".into(),
                    label: "Start date".into(),
                    kind: FieldType::Date,
                    required: false,
                    default: Some("2026-12-01".into()),
                    options: vec![],
                    max_length: None,
                    section: "contact".into(),
                },
            ],
        }
    }

    pub(in crate::resources) const SOURCE: &str =
        "Intro text that is not addressable.\r\n\r\n# Background #\r\nThe supplier   ships\r\n  monthly.\r\n\r\nSecond\tparagraph.\r\n## Other\r\nx\r\n";

    pub(in crate::resources) const LIMITS: Limits = Limits {
        max_input_bytes: 5_242_880,
        max_output_bytes: 5_242_880,
        timeout_seconds: 60,
    };

    #[test]
    fn reads_source_sections() {
        let s = source_sections(SOURCE.as_bytes(), "text/markdown; charset=utf-8").unwrap();
        assert_eq!(s[0], ("Background".into(), vec!["The supplier ships monthly.".into(), "Second paragraph.".into()]));
        assert_eq!(s[1], ("Other".into(), vec!["x".into()]));
        assert_eq!(heading("#NoSpace"), None);
        assert_eq!(heading("####### seven"), None);
        assert_eq!(heading("## C# notes"), Some("C# notes".into()));
        assert_eq!(source_sections(b"PK\x03\x04 xl/vbaProject.bin", "text/plain").unwrap_err().reason, "macro_bearing");
        assert_eq!(source_sections(b"a\x01b", "text/plain").unwrap_err().reason, "invalid_encoding");
        assert_eq!(source_sections(b"a", "image/png").unwrap_err().reason, "unsupported_input");
    }

    #[test]
    fn produces_a_deterministic_package_with_controls() {
        let spec = form();
        let a = produce(&spec, None, Some((SOURCE.as_bytes(), "text/plain")), &LIMITS).unwrap();
        let b = produce(&spec, None, Some((SOURCE.as_bytes(), "text/plain")), &LIMITS).unwrap();
        assert_eq!(a.docx, b.docx);
        assert_eq!(&a.docx[..4], b"PK\x03\x04");
        assert_eq!(a.losses, vec!["required_not_enforced", "max_length_not_enforced"]);
        assert_eq!(a.inventory["paragraphs"], 3);
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(a.docx)).unwrap();
        let mut doc = String::new();
        z.by_name("word/document.xml").unwrap().read_to_string(&mut doc).unwrap();
        assert!(doc.contains("<w:tag w:val=\"name\"/>"));
        assert!(doc.contains("Prepared for &lt;review&gt;."));
        assert!(doc.contains("w:fullDate=\"2026-12-01T00:00:00Z\""));
        assert!(!doc.contains("documentProtection"));
    }

    #[test]
    fn refuses_a_missing_source_heading_and_a_small_output_limit() {
        let mut spec = form();
        spec.sections[0].from_source = Some("Nope".into());
        let e = produce(&spec, None, Some((SOURCE.as_bytes(), "text/plain")), &LIMITS).err().unwrap();
        assert_eq!(e.reason, "missing_section");
        let tight = Limits { max_output_bytes: 1024, ..LIMITS };
        let e = produce(&form(), None, Some((SOURCE.as_bytes(), "text/plain")), &tight).err().unwrap();
        assert_eq!(e.reason, "exceeds_limits");
    }
}
