//! Cowork 23e (ADR-0238 addendum): the conversion validator, written apart from the producer.
//!
//! It never calls the producer, its layout or its writer. Expected values come from the pinned
//! source through the validator's own walk ([`source_facts`]); the delivered bytes are opened with
//! a separate reader: a PDF through lopdf's object model with the validator's own content-stream
//! text walk ([`pdf_words`]) — not the extraction the PDF → Markdown producer uses — and Markdown
//! through a CommonMark parse of the delivered text. Each requested preservation (text order,
//! headings, links, tables, images) is a check; a loss that breaks a requested preservation fails
//! validation even when the file opens. Fidelity is measured as the share of source characters,
//! in order, that the output does not carry (‰), compared with the request's tolerance.
use super::{Profile, Spec};
use lopdf::{Document, Object, content::Content};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde_json::{Value, json};

/// Check identifiers, in the order they run.
pub(in crate::resources) const CHECKS: [(&str, &str); 9] = [
    ("input_safe", "The source is the stated type, readable, not encrypted and carries no active content"),
    ("output_opens", "The delivered file opens in an independent reader of its type"),
    ("no_active_content", "The delivered file carries no script, launch, form or embedded-file action"),
    ("bounds", "Pages, elements and bytes stay within the requested bounds"),
    ("text_order", "Source text appears in the same order, within the requested tolerance"),
    ("headings", "Source headings are carried as headings, in order"),
    ("links", "Source link targets are carried as links"),
    ("tables", "Table cells are carried in reading order with their structure"),
    ("images", "Source images are carried"),
];

pub(in crate::resources) struct Check {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

pub(in crate::resources) struct Validation {
    pub passed: bool,
    pub checks: Vec<Check>,
    pub expected: Value,
}

impl Validation {
    pub(in crate::resources) fn checks_json(&self) -> Value {
        json!(self
            .checks
            .iter()
            .map(|c| json!({"id":c.id,"outcome":if c.passed { "passed" } else { "failed" },"detail":c.detail}))
            .collect::<Vec<_>>())
    }
}

/// What the source holds, read by the validator.
#[derive(Default)]
pub(in crate::resources) struct Facts {
    pub words: Vec<String>,
    pub headings: Vec<String>,
    pub links: Vec<String>,
    /// Words of each table, in reading order.
    pub table_words: Vec<Vec<String>>,
    pub tables: usize,
    pub images: usize,
    pub pages: Option<usize>,
}

fn words(s: &str) -> impl Iterator<Item = String> + '_ {
    s.split_whitespace().map(str::to_owned)
}

/// Markdown facts from a CommonMark walk (headings, plain text in order, links, tables, images).
pub(in crate::resources) fn markdown_facts(src: &str) -> (Facts, usize, bool) {
    let mut f = Facts::default();
    let mut text = String::new();
    let mut heading: Option<String> = None;
    let mut in_table = false;
    let mut in_image = 0usize;
    let mut blocks = 0usize;
    let mut html = false;
    for ev in Parser::new_ext(src, Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS) {
        match ev {
            Event::Start(Tag::Heading { .. }) => heading = Some(String::new()),
            Event::End(TagEnd::Heading(_)) => {
                if let Some(h) = heading.take() {
                    f.headings.push(h.split_whitespace().collect::<Vec<_>>().join(" "));
                }
                text.push('\n');
                blocks += 1;
            }
            Event::End(TagEnd::Paragraph | TagEnd::CodeBlock | TagEnd::Item | TagEnd::TableCell) => {
                text.push('\n');
                if !in_table {
                    blocks += 1;
                }
            }
            Event::Start(Tag::Table(_)) => {
                in_table = true;
                f.tables += 1;
                f.table_words.push(Vec::new());
            }
            Event::End(TagEnd::Table) => {
                in_table = false;
                blocks += 1;
            }
            Event::Start(Tag::Link { dest_url, .. }) => f.links.push(dest_url.to_string()),
            Event::Start(Tag::Image { .. }) => {
                f.images += 1;
                in_image += 1;
            }
            Event::End(TagEnd::Image) => in_image = in_image.saturating_sub(1),
            Event::Text(t) | Event::Code(t) if in_image == 0 => {
                if let Some(h) = heading.as_mut() {
                    h.push_str(&t);
                }
                if in_table {
                    if let Some(t_words) = f.table_words.last_mut() {
                        t_words.extend(words(&t));
                    }
                }
                text.push_str(&t);
            }
            Event::SoftBreak | Event::HardBreak => text.push(' '),
            Event::Html(h) | Event::InlineHtml(h) if !h.trim().is_empty() => html = true,
            _ => {}
        }
    }
    f.words = words(&text).collect();
    (f, blocks, html)
}

fn as_name_eq(o: &Object, name: &[u8]) -> bool {
    o.as_name().is_ok_and(|n| n == name)
}

/// The validator's own text walk over a page's content stream: shown strings are decoded with
/// the font's encoding; a new text object, a line move or a wide `TJ` gap separates words.
fn page_text(doc: &Document, page: lopdf::ObjectId) -> String {
    let fonts = doc.get_page_fonts(page).unwrap_or_default();
    let Ok(data) = doc.get_page_content_with_limit(page, super::producer::PAGE_CONTENT_MAX) else { return String::new() };
    let Ok(content) = Content::decode(&data) else { return String::new() };
    let mut out = String::new();
    let mut font: Option<&lopdf::Dictionary> = None;
    let show = |out: &mut String, font: Option<&lopdf::Dictionary>, o: &Object| {
        if let (Some(f), Ok(bytes)) = (font, o.as_str()) {
            if let Ok(enc) = f.get_font_encoding(doc) {
                if let Ok(s) = Document::decode_text(&enc, bytes) {
                    out.push_str(&s);
                }
            }
        }
    };
    for op in &content.operations {
        match op.operator.as_str() {
            "Tf" => font = op.operands.first().and_then(|n| n.as_name().ok()).and_then(|n| fonts.get(n).copied()),
            "BT" | "ET" | "T*" => out.push('\n'),
            "Td" | "TD" if op.operands.get(1).and_then(|y| y.as_float().ok()).is_some_and(|y| y != 0.0) => out.push('\n'),
            "Tm" => out.push('\n'),
            "Tj" => {
                if let Some(o) = op.operands.first() {
                    show(&mut out, font, o);
                }
            }
            "'" | "\"" => {
                out.push('\n');
                if let Some(o) = op.operands.last() {
                    show(&mut out, font, o);
                }
            }
            "TJ" => {
                if let Some(Ok(arr)) = op.operands.first().map(Object::as_array) {
                    for o in arr {
                        match o {
                            Object::String(..) => show(&mut out, font, o),
                            n => {
                                if n.as_float().is_ok_and(|v| v < -200.0) {
                                    out.push(' ');
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Every page's words, in content order.
pub(in crate::resources) fn pdf_words(doc: &Document) -> Vec<String> {
    let mut all = Vec::new();
    for id in doc.get_pages().values() {
        all.extend(words(&page_text(doc, *id)));
    }
    all
}

fn pdf_links(doc: &Document) -> Vec<String> {
    let mut out = Vec::new();
    for id in doc.get_pages().values() {
        for a in doc.get_page_annotations(*id).unwrap_or_default() {
            if !a.get(b"Subtype").is_ok_and(|s| as_name_eq(s, b"Link")) {
                continue;
            }
            if let Ok(uri) = a.get_deref(b"A", doc).and_then(Object::as_dict).and_then(|d| d.get_deref(b"URI", doc)).and_then(Object::as_str) {
                out.push(String::from_utf8_lossy(uri).into_owned());
            }
        }
    }
    out
}

fn pdf_images(doc: &Document) -> usize {
    doc.get_pages().values().map(|id| doc.get_page_images(*id).map(|v| v.len()).unwrap_or(0)).sum()
}

/// Open a PDF independently: refuse encryption and active content.
pub(in crate::resources) fn open_pdf(bytes: &[u8]) -> Result<Document, String> {
    if !bytes.starts_with(b"%PDF-") {
        return Err("not a PDF".into());
    }
    let doc = Document::load_mem(bytes).map_err(|e| format!("unreadable: {e}"))?;
    if doc.is_encrypted() || doc.trailer.has(b"Encrypt") {
        return Err("encrypted".into());
    }
    Ok(doc)
}

fn active(doc: &Document) -> Option<String> {
    for obj in doc.objects.values() {
        let d = match obj {
            Object::Dictionary(d) => d,
            Object::Stream(s) => &s.dict,
            _ => continue,
        };
        for k in [&b"JS"[..], b"JavaScript", b"EmbeddedFiles", b"EF", b"RichMedia", b"XFA", b"AA"] {
            if d.has(k) {
                return Some(String::from_utf8_lossy(k).into_owned());
            }
        }
        if let Ok(s) = d.get(b"S") {
            for a in [&b"JavaScript"[..], b"Launch", b"SubmitForm", b"ImportData", b"ResetForm", b"Rendition", b"GoToR", b"GoToE"] {
                if as_name_eq(s, a) {
                    return Some(String::from_utf8_lossy(a).into_owned());
                }
            }
        }
    }
    None
}

/// Source facts for the spec's source type.
pub(in crate::resources) fn source_facts(spec: &Spec, source: &[u8]) -> Result<Facts, String> {
    match spec.profile {
        Profile::MarkdownToPdf | Profile::MarkdownToDocx => {
            let text = std::str::from_utf8(source).map_err(|_| "the source is not UTF-8".to_owned())?;
            Ok(markdown_facts(text).0)
        }
        Profile::PdfToMarkdown => {
            let doc = open_pdf(source)?;
            if let Some(a) = active(&doc) {
                return Err(format!("the source carries active content (/{a})"));
            }
            let toc = doc.get_toc().map(|t| t.toc).unwrap_or_default();
            Ok(Facts {
                words: pdf_words(&doc),
                headings: toc.into_iter().map(|t| t.title.split_whitespace().collect::<Vec<_>>().join(" ")).collect(),
                links: pdf_links(&doc),
                table_words: vec![],
                tables: 0,
                images: pdf_images(&doc),
                pages: Some(doc.get_pages().len()),
            })
        }
    }
}

/// In-order coverage of `want` by `have`: (matched words, missing characters, total characters).
pub(in crate::resources) fn in_order(want: &[String], have: &[String]) -> (usize, usize, usize) {
    const WINDOW: usize = 64;
    let mut j = 0usize;
    let (mut matched, mut missing, mut total) = (0, 0, 0);
    for w in want {
        let n = w.chars().count();
        total += n;
        let end = (j + WINDOW).min(have.len());
        match have[j..end].iter().position(|h| h == w) {
            Some(p) => {
                matched += 1;
                j += p + 1;
            }
            None => missing += n,
        }
    }
    (matched, missing, total)
}

/// Most of `want` matched in order, trying every output position of its first word as the start.
fn best_in_order(want: &[String], have: &[String]) -> usize {
    let Some(first) = want.first() else { return 0 };
    (0..have.len()).filter(|&i| &have[i] == first).map(|i| in_order(want, &have[i..]).0).max().unwrap_or(0)
}

pub(in crate::resources) fn permille(missing: usize, total: usize) -> u32 {
    if total == 0 { 0 } else { ((missing as u64 * 1000).div_ceil(total as u64)) as u32 }
}

fn in_sequence(want: &[String], have: &[String]) -> Vec<String> {
    let mut j = 0;
    let mut absent = Vec::new();
    for w in want {
        match have[j..].iter().position(|h| h == w) {
            Some(p) => j += p + 1,
            None => absent.push(w.clone()),
        }
    }
    absent
}

fn annotatable(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    l.starts_with("https://") || l.starts_with("http://") || l.starts_with("mailto:")
}

/// Validate the delivered `output` against the pinned `source` (see the module docs).
pub(in crate::resources) fn validate(spec: &Spec, source: &[u8], output: &[u8], max_output: usize) -> Validation {
    let mut checks = Vec::new();
    let mut push = |id, passed, detail: String| checks.push(Check { id, passed, detail });
    let facts = match source_facts(spec, source) {
        Ok(f) => {
            push("input_safe", true, "The source was read independently.".into());
            f
        }
        Err(e) => {
            push("input_safe", false, format!("The source could not be read independently: {e}."));
            Facts::default()
        }
    };
    // Read the delivered bytes.
    let (out_words, out_headings, out_links, out_images, out_pages, out_blocks, opened, act): (
        Vec<String>,
        Vec<String>,
        Vec<String>,
        usize,
        Option<usize>,
        Option<usize>,
        Result<(), String>,
        Option<String>,
    ) = match spec.profile {
        Profile::MarkdownToPdf | Profile::MarkdownToDocx => match open_pdf(output) {
            Ok(doc) => {
                let toc = doc.get_toc().map(|t| t.toc).unwrap_or_default();
                (
                    pdf_words(&doc),
                    toc.into_iter().map(|t| t.title).collect(),
                    pdf_links(&doc),
                    pdf_images(&doc),
                    Some(doc.get_pages().len()),
                    None,
                    Ok(()),
                    active(&doc),
                )
            }
            Err(e) => (vec![], vec![], vec![], 0, None, None, Err(e), None),
        },
        Profile::PdfToMarkdown => match std::str::from_utf8(output) {
            Ok(text) => {
                let (f, blocks, html) = markdown_facts(text);
                (f.words, f.headings, f.links, f.images, None, Some(blocks), Ok(()), html.then(|| "raw HTML".to_owned()))
            }
            Err(_) => (vec![], vec![], vec![], 0, None, None, Err("not UTF-8".into()), None),
        },
    };
    let what = if spec.profile == Profile::PdfToMarkdown { "Markdown" } else { "PDF" };
    match &opened {
        Ok(()) => push("output_opens", true, format!("The delivered {what} opened in the validator's own reader.")),
        Err(e) => push("output_opens", false, format!("The delivered {what} did not open: {e}.")),
    }
    match &act {
        None => push("no_active_content", opened.is_ok(), if opened.is_ok() { "No active content.".into() } else { "Not checked: the file did not open.".into() }),
        Some(a) => push("no_active_content", false, format!("The delivered file carries {a}.")),
    }
    let mut over = Vec::new();
    if output.len() > max_output {
        over.push(format!("{} bytes over the {max_output}-byte limit", output.len()));
    }
    if let Some(p) = out_pages {
        if p == 0 || p > spec.max_pages {
            over.push(format!("{p} pages (1 to {} allowed)", spec.max_pages));
        }
    }
    if let Some(p) = facts.pages {
        if p > spec.max_pages {
            over.push(format!("a {p}-page source (at most {})", spec.max_pages));
        }
    }
    if let Some(b) = out_blocks {
        if b > spec.max_elements {
            over.push(format!("{b} elements (at most {})", spec.max_elements));
        }
    }
    let pages_note = out_pages.or(facts.pages).map(|p| format!("{p} pages, ")).unwrap_or_default();
    push(
        "bounds",
        over.is_empty() && opened.is_ok(),
        if over.is_empty() { format!("{pages_note}{} bytes, within bounds.", output.len()) } else { format!("Over bounds: {}.", over.join("; ")) },
    );
    let (matched, missing, total) = in_order(&facts.words, &out_words);
    let loss = permille(missing, total);
    let tol = spec.max_text_loss_permille;
    let measured = format!("{matched} of {} source words carried in order; {loss}‰ of source characters missing", facts.words.len());
    if spec.preserve.text_order {
        push("text_order", loss <= tol && opened.is_ok(), format!("{measured} (tolerance {tol}‰)."));
    } else {
        push("text_order", true, format!("{measured}; text order was not requested, so this is stated, not enforced."));
    }
    let mut absent = in_sequence(&facts.headings, &out_headings);
    if spec.profile != Profile::PdfToMarkdown {
        // A PDF outline entry is not enough: the heading must also be visible on the page.
        for h in &facts.headings {
            let w: Vec<String> = words(h).collect();
            if !w.is_empty() && !out_words.windows(w.len()).any(|x| x == w.as_slice()) && !absent.contains(h) {
                absent.push(h.clone());
            }
        }
    }
    let hd = if absent.is_empty() {
        format!("{} of {} headings carried in order.", facts.headings.len(), facts.headings.len())
    } else {
        format!("{} of {} headings missing or out of order: {}.", absent.len(), facts.headings.len(), absent.iter().take(5).cloned().collect::<Vec<_>>().join("; "))
    };
    push("headings", !spec.preserve.headings || absent.is_empty(), if spec.preserve.headings { hd } else { format!("Not requested. {hd}") });
    let want_links: Vec<&String> = facts.links.iter().collect();
    let lost_links: Vec<&String> = want_links.iter().copied().filter(|u| !annotatable(u) || !out_links.contains(u)).collect();
    let ld = if lost_links.is_empty() {
        format!("{} of {} link targets carried.", want_links.len(), want_links.len())
    } else {
        format!("{} of {} link targets not carried: {}.", lost_links.len(), want_links.len(), lost_links.iter().take(5).map(|s| s.as_str()).collect::<Vec<_>>().join(", "))
    };
    push("links", !spec.preserve.links || lost_links.is_empty(), if spec.preserve.links { ld } else { format!("Not requested. {ld}") });
    let (tables_ok, td) = match spec.profile {
        Profile::PdfToMarkdown => (false, "A PDF carries no table structure this lane can detect, so table structure is not carried.".to_owned()),
        _ => {
            // Each table is matched from wherever its first word appears in the output (best
            // start), since a table may sit far from the previous table.
            let m: usize = facts.table_words.iter().map(|t| best_in_order(t, &out_words)).sum();
            let n: usize = facts.table_words.iter().map(Vec::len).sum();
            if facts.tables == 0 {
                (true, "The source has no tables.".to_owned())
            } else if m == n {
                (true, format!("All {n} words of {} table(s) carried in reading order, drawn as a grid.", facts.tables))
            } else {
                (false, format!("{} of {n} table words missing from {} table(s).", n - m, facts.tables))
            }
        }
    };
    push("tables", !spec.preserve.tables || tables_ok, if spec.preserve.tables { td } else { format!("Not requested. {td}") });
    let images_ok = out_images >= facts.images;
    let id = format!("{} of {} source images carried.", out_images.min(facts.images), facts.images);
    push("images", !spec.preserve.images || images_ok, if spec.preserve.images { id } else { format!("Not requested. {id}") });
    let passed = checks.iter().all(|c| c.passed);
    Validation {
        passed,
        checks,
        expected: json!({"sourceWords":facts.words.len(),"matchedWords":matched,"textLossPermille":loss,
            "headings":facts.headings,"links":facts.links,"tables":facts.tables,"images":facts.images,
            "sourcePages":facts.pages,"outputPages":out_pages}),
    }
}

/// Compare what an independent PDF reader extracted with the source and the delivered page count.
pub(in crate::resources) fn compare_pages(spec: &Spec, source: &[u8], delivered: &[u8], pages: u32, text: &str) -> (Vec<String>, Value) {
    let mut mismatches = Vec::new();
    let facts = source_facts(spec, source).unwrap_or_default();
    let delivered_pages = open_pdf(delivered).map(|d| d.get_pages().len()).unwrap_or(0);
    if pages as usize != delivered_pages {
        mismatches.push(format!("the reader showed {pages} pages; the delivered PDF has {delivered_pages}"));
    }
    let seen: Vec<String> = words(text).collect();
    let (matched, missing, total) = in_order(&facts.words, &seen);
    let loss = permille(missing, total);
    if spec.preserve.text_order && loss > spec.max_text_loss_permille {
        mismatches.push(format!("{loss}‰ of source characters are missing from the reader's text (tolerance {}‰)", spec.max_text_loss_permille));
    }
    if spec.preserve.headings {
        let flat = seen.join(" ");
        let mut at = 0usize;
        for h in &facts.headings {
            match flat[at..].find(h.as_str()) {
                Some(p) => at += p + h.len(),
                None => mismatches.push(format!("heading “{h}” is missing or out of order in the reader's text")),
            }
        }
    }
    (mismatches, json!({"pages":pages,"deliveredPages":delivered_pages,"sourceWords":facts.words.len(),
        "matchedWords":matched,"textLossPermille":loss}))
}

/// Apply a reader's edit to the delivered Markdown and compare what it showed after reopening.
pub(in crate::resources) fn edit_reopen(
    delivered: &[u8],
    find: &str,
    replace: &str,
    reopened: &str,
    headings: &[String],
) -> Result<(Vec<String>, Value), String> {
    let text = std::str::from_utf8(delivered).map_err(|_| "The delivered Markdown is not UTF-8.".to_owned())?;
    if find.is_empty() || text.matches(find).count() != 1 {
        return Err("The edited text must occur exactly once in the delivered Markdown.".into());
    }
    let expected = text.replacen(find, replace, 1);
    let lf = |s: &str| s.replace("\r\n", "\n").trim_end().to_owned();
    let mut mismatches = Vec::new();
    if lf(&expected) != lf(reopened) {
        mismatches.push("after saving and reopening, the text differs from the delivered Markdown with the reported edit".into());
    }
    let (f, _, _) = markdown_facts(&expected);
    let shown: Vec<String> = headings.iter().map(|h| h.split_whitespace().collect::<Vec<_>>().join(" ")).collect();
    if f.headings != shown {
        mismatches.push(format!("after reopening, the reader shows headings [{}] instead of [{}]", shown.join(" | "), f.headings.join(" | ")));
    }
    Ok((mismatches, json!({"edit":{"find":find,"replace":replace},"reopenedChars":reopened.chars().count(),
        "headings":shown,"expectedHeadings":f.headings})))
}

#[cfg(test)]
mod tests {
    use super::super::tests::spec;
    use super::super::{DEFAULT_LIMITS, producer};
    use super::*;

    const MD: &str = "# Quarterly report\n\nRevenue grew in **every** region; see [the dashboard](https://example.test/d).\n\n\
        ## Regions\n\n| Region | Revenue |\n|---|---|\n| North | 1,200 |\n| Süd | 980 |\n\n- first point\n- second point\n";

    #[test]
    fn validates_a_markdown_to_pdf_conversion() {
        let s = spec(Profile::MarkdownToPdf);
        let out = producer::produce(&s, MD.as_bytes(), &DEFAULT_LIMITS).ok().unwrap();
        let v = validate(&s, MD.as_bytes(), &out.bytes, DEFAULT_LIMITS.max_output_bytes);
        for c in &v.checks {
            assert!(c.passed, "{}: {}", c.id, c.detail);
        }
        assert_eq!(v.expected["textLossPermille"], 0);
    }

    #[test]
    fn fails_text_order_for_missing_glyphs_beyond_tolerance() {
        let mut s = spec(Profile::MarkdownToPdf);
        s.max_text_loss_permille = 0;
        let src = "# 漢字 report\n\nThe 漢字 text.\n";
        let out = producer::produce(&s, src.as_bytes(), &DEFAULT_LIMITS).ok().unwrap();
        assert!(out.losses.iter().any(|l| l.kind == "missing_glyph"));
        let v = validate(&s, src.as_bytes(), &out.bytes, DEFAULT_LIMITS.max_output_bytes);
        assert!(!v.passed);
        assert!(!v.checks.iter().find(|c| c.id == "text_order").unwrap().passed);
        assert!(!v.checks.iter().find(|c| c.id == "headings").unwrap().passed);
    }

    #[test]
    fn fails_requested_images_and_relative_links() {
        let mut s = spec(Profile::MarkdownToPdf);
        s.preserve.images = true;
        let src = "Text ![alt](https://img.test/a.png) and [rel](./b.md).\n";
        let out = producer::produce(&s, src.as_bytes(), &DEFAULT_LIMITS).ok().unwrap();
        let v = validate(&s, src.as_bytes(), &out.bytes, DEFAULT_LIMITS.max_output_bytes);
        assert!(!v.checks.iter().find(|c| c.id == "images").unwrap().passed);
        assert!(!v.checks.iter().find(|c| c.id == "links").unwrap().passed);
    }

    #[test]
    fn matches_a_table_far_from_the_start_of_the_output() {
        let w = |s: &str| s.split(' ').map(str::to_owned).collect::<Vec<_>>();
        let mut have = w("Region intro");
        have.extend(std::iter::repeat_n("filler".to_owned(), 200));
        have.extend(w("Region Orders North 1"));
        assert_eq!(best_in_order(&w("Region Orders North 1"), &have), 4);
    }

    #[test]
    fn validates_pdf_to_markdown_and_fails_requested_tables() {
        let pdf = producer::produce(&spec(Profile::MarkdownToPdf), MD.as_bytes(), &DEFAULT_LIMITS).ok().unwrap().bytes;
        let mut s = spec(Profile::PdfToMarkdown);
        let md = producer::produce(&s, &pdf, &DEFAULT_LIMITS).ok().unwrap();
        let v = validate(&s, &pdf, &md.bytes, DEFAULT_LIMITS.max_output_bytes);
        for c in &v.checks {
            assert!(c.passed, "{}: {}", c.id, c.detail);
        }
        s.preserve.tables = true;
        let v = validate(&s, &pdf, &md.bytes, DEFAULT_LIMITS.max_output_bytes);
        assert!(!v.passed);
    }

    #[test]
    fn compares_reader_observations() {
        let s = spec(Profile::MarkdownToPdf);
        let pdf = producer::produce(&s, MD.as_bytes(), &DEFAULT_LIMITS).ok().unwrap().bytes;
        let text = pdf_words(&open_pdf(&pdf).unwrap()).join(" ");
        assert!(compare_pages(&s, MD.as_bytes(), &pdf, 1, &text).0.is_empty());
        assert!(!compare_pages(&s, MD.as_bytes(), &pdf, 2, "Quarterly").0.is_empty());
        let md = b"# A\n\nOld text.\n";
        let (m, _) = edit_reopen(md, "Old", "New", "# A\n\nNew text.\n", &["A".into()]).unwrap();
        assert!(m.is_empty());
        let (m, _) = edit_reopen(md, "Old", "New", "# A\n\nOld text.\n", &["A".into()]).unwrap();
        assert_eq!(m.len(), 1);
        assert!(edit_reopen(md, "missing", "x", "", &[]).is_err());
    }
}
