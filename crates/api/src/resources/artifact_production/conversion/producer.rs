//! Cowork 23e (ADR-0238 addendum): the conversion producer.
//!
//! [`screen`] runs at preview and again inside the leased attempt: it refuses input that is not
//! the stated source type, not valid UTF-8 Markdown, encrypted, active (script, launch, embedded
//! file or form actions; script-bearing HTML or `javascript:` links), image-only (OCR is a separate
//! capability) or over the job's bounds, each with a specific reason. It also states every loss
//! the conversion will make. [`produce`] then writes the target:
//!
//! - **Markdown → PDF**: laid out by [`super::markdown`] and written by [`super::pdf`].
//! - **PDF → Markdown** (text-bearing PDFs): each page's text, in content order, with lines that
//!   match the document outline written as headings and each page's link targets listed after it.
//!   Layout, tables and images do not survive and are stated as losses.
//!
//! Nothing here runs a process, opens a file or reaches the network.
use super::{Limits, Loss, Profile, Spec, markdown, pdf};
use lopdf::{Document, Object};
use serde_json::{Value, json};

pub(in crate::resources) struct Refusal {
    pub reason: &'static str,
    pub detail: String,
}

fn refuse(reason: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal { reason, detail: detail.into() }
}

/// What screening learned about the source.
pub(in crate::resources) struct Screened {
    pub detected: &'static str,
    pub pages: Option<usize>,
    pub elements: usize,
    pub headings: usize,
    pub links: usize,
    pub tables: Option<usize>,
    pub images: usize,
    pub losses: Vec<Loss>,
}

pub(in crate::resources) struct Produced {
    pub bytes: Vec<u8>,
    pub losses: Vec<Loss>,
    pub summary: Value,
}

/// Most decompressed content bytes read from one PDF page.
pub(in crate::resources) const PAGE_CONTENT_MAX: usize = 16 * 1024 * 1024;

/// Action types and keys that make a PDF active (scripts, launches, embedded files, forms).
const ACTIVE_KEYS: [&[u8]; 8] = [b"JS", b"JavaScript", b"EmbeddedFiles", b"EmbeddedFile", b"EF", b"RichMedia", b"XFA", b"AA"];
const ACTIVE_ACTIONS: [&[u8]; 9] =
    [b"JavaScript", b"Launch", b"SubmitForm", b"ImportData", b"ResetForm", b"Rendition", b"RichMediaExecute", b"GoToR", b"GoToE"];

/// The first active construct of a loaded PDF, if any.
pub(in crate::resources) fn pdf_active(doc: &Document) -> Option<String> {
    for obj in doc.objects.values() {
        let dict = match obj {
            Object::Dictionary(d) => d,
            Object::Stream(s) => &s.dict,
            _ => continue,
        };
        for (k, v) in dict.iter() {
            if ACTIVE_KEYS.contains(&k.as_slice()) {
                return Some(format!("/{}", String::from_utf8_lossy(k)));
            }
            if k.as_slice() == b"S" {
                if let Ok(n) = v.as_name() {
                    if ACTIVE_ACTIONS.contains(&n) {
                        return Some(format!("/S /{}", String::from_utf8_lossy(n)));
                    }
                }
            }
        }
    }
    None
}

/// Load a PDF source, refusing encrypted, unreadable and active documents.
pub(in crate::resources) fn load_pdf(bytes: &[u8]) -> Result<Document, Refusal> {
    if !bytes.starts_with(b"%PDF-") {
        return Err(refuse("unsupported_input", "The input is not a PDF (it does not start with %PDF-)."));
    }
    if bytes.windows(8).any(|w| w == b"/Encrypt") {
        return Err(refuse("encrypted_input", "The PDF is encrypted; encrypted documents are refused, not decrypted."));
    }
    let doc = Document::load_mem(bytes).map_err(|e| refuse("unsupported_input", format!("The PDF could not be read: {e}.")))?;
    if doc.is_encrypted() || doc.trailer.has(b"Encrypt") {
        return Err(refuse("encrypted_input", "The PDF is encrypted; encrypted documents are refused, not decrypted."));
    }
    if let Some(what) = pdf_active(&doc) {
        return Err(refuse("active_content", format!("The PDF carries active content ({what}); it is refused rather than converted.")));
    }
    Ok(doc)
}

/// Script-bearing HTML or a script link in Markdown, if any.
fn markdown_active(src: &str) -> Option<&'static str> {
    use pulldown_cmark::{Event, Parser, Tag};
    let script = regex::Regex::new(r"(?i)<\s*(script|iframe|object|embed|form)\b|\son[a-z]+\s*=").expect("pattern");
    let bad_url = |u: &str| {
        let l = u.trim().to_ascii_lowercase();
        l.starts_with("javascript:") || l.starts_with("vbscript:") || l.starts_with("data:text/html")
    };
    for ev in Parser::new_ext(src, markdown::options()) {
        match ev {
            Event::Html(h) | Event::InlineHtml(h) if script.is_match(&h) => return Some("script-bearing HTML"),
            Event::Start(Tag::Link { dest_url, .. }) | Event::Start(Tag::Image { dest_url, .. }) if bad_url(&dest_url) => {
                return Some("a script link");
            }
            _ => {}
        }
    }
    None
}

fn markdown_source(bytes: &[u8]) -> Result<&str, Refusal> {
    if bytes.starts_with(b"%PDF-") || bytes.starts_with(b"PK\x03\x04") {
        return Err(refuse("unsupported_input", "The input is a binary document, not Markdown text."));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| refuse("invalid_encoding", "The Markdown is not valid UTF-8."))?;
    if text.contains('\0') {
        return Err(refuse("invalid_encoding", "The Markdown contains NUL characters."));
    }
    if let Some(what) = markdown_active(text) {
        return Err(refuse("active_content", format!("The Markdown contains {what}; it is refused rather than converted.")));
    }
    Ok(text)
}

/// Each page's text, in content order.
pub(in crate::resources) fn page_texts(doc: &Document) -> Result<Vec<String>, Refusal> {
    let pages: Vec<u32> = doc.get_pages().keys().copied().collect();
    pages
        .iter()
        .map(|n| {
            doc.extract_text_with_limit(&[*n], PAGE_CONTENT_MAX)
                .map_err(|e| refuse("unsupported_input", format!("Page {n}'s text could not be read: {e}.")))
        })
        .collect()
}

/// The URI targets of one page's link annotations.
pub(in crate::resources) fn page_uris(doc: &Document, page: lopdf::ObjectId) -> Vec<String> {
    let mut out = Vec::new();
    for a in doc.get_page_annotations(page).unwrap_or_default() {
        let Ok(action) = a.get_deref(b"A", doc).and_then(Object::as_dict) else { continue };
        if let Ok(uri) = action.get_deref(b"URI", doc).and_then(Object::as_str) {
            out.push(String::from_utf8_lossy(uri).into_owned());
        }
    }
    out
}

fn bounds(spec: &Spec, limits: &Limits, len: usize) -> Result<(), Refusal> {
    if len > limits.max_input_bytes {
        return Err(refuse("exceeds_limits", format!("The input is {len} bytes, over the {}-byte limit.", limits.max_input_bytes)));
    }
    let _ = spec;
    Ok(())
}

/// Screen the source and state the losses (see the module docs).
pub(in crate::resources) fn screen(spec: &Spec, bytes: &[u8], limits: &Limits) -> Result<Screened, Refusal> {
    bounds(spec, limits, bytes.len())?;
    match spec.profile {
        Profile::MarkdownToPdf | Profile::MarkdownToDocx => {
            let text = markdown_source(bytes)?;
            let parsed = markdown::parse(text);
            if parsed.elements() > spec.max_elements {
                return Err(refuse(
                    "exceeds_limits",
                    format!("The Markdown has {} elements, over the {} requested.", parsed.elements(), spec.max_elements),
                ));
            }
            let laid = markdown::layout(&parsed);
            if laid.pages.len() > spec.max_pages {
                return Err(refuse(
                    "exceeds_limits",
                    format!("The PDF would have {} pages, over the {} requested.", laid.pages.len(), spec.max_pages),
                ));
            }
            let mut losses = parsed.losses.clone();
            losses.extend(laid.losses);
            Ok(Screened {
                detected: super::MARKDOWN_MIME,
                pages: Some(laid.pages.len()),
                elements: parsed.elements(),
                headings: parsed.headings,
                links: parsed.links,
                tables: Some(parsed.tables),
                images: parsed.images,
                losses,
            })
        }
        Profile::PdfToMarkdown => {
            let doc = load_pdf(bytes)?;
            let pages = doc.get_pages();
            if pages.is_empty() {
                return Err(refuse("unsupported_input", "The PDF has no pages."));
            }
            if pages.len() > spec.max_pages {
                return Err(refuse("exceeds_limits", format!("The PDF has {} pages, over the {} requested.", pages.len(), spec.max_pages)));
            }
            let texts = page_texts(&doc)?;
            if texts.iter().all(|t| t.trim().is_empty()) {
                return Err(refuse(
                    "image_only_pdf",
                    "The PDF has no extractable text (scanned or image-only). Recognizing text (OCR) is a separate capability that is not qualified here.",
                ));
            }
            let toc = doc.get_toc().map(|t| t.toc).unwrap_or_default();
            let mut losses = vec![Loss::new(
                "layout_not_preserved",
                "document".into(),
                "Page layout, fonts and paragraph spacing become plain Markdown paragraphs.".into(),
            )];
            if pages.len() > 1 {
                losses.push(Loss::new("page_breaks_dropped", "document".into(), format!("{} page breaks are not kept.", pages.len() - 1)));
            }
            losses.push(Loss::new(
                "table_structure_not_detected",
                "document".into(),
                "A PDF carries no table structure this converter can detect; table cells become text lines.".into(),
            ));
            if !toc.is_empty() {
                losses.push(Loss::new(
                    "heading_level_approximate",
                    "document".into(),
                    "Headings are recognized from the PDF outline; their levels follow the outline, not the original styling.".into(),
                ));
            }
            let mut links = 0;
            let mut images = 0;
            for (n, id) in &pages {
                let uris = page_uris(&doc, *id);
                if !uris.is_empty() {
                    links += uris.len();
                    losses.push(Loss::new(
                        "link_position_approximate",
                        format!("page {n}"),
                        format!("{} link target(s) are listed after the page's text, not on their anchor words.", uris.len()),
                    ));
                }
                let imgs = doc.get_page_images(*id).map(|v| v.len()).unwrap_or(0);
                if imgs > 0 {
                    images += imgs;
                    losses.push(Loss::new("image_dropped", format!("page {n}"), format!("{imgs} image(s) are not carried into Markdown.")));
                }
            }
            let lines = texts.iter().map(|t| t.lines().filter(|l| !l.trim().is_empty()).count()).sum::<usize>();
            if lines > spec.max_elements {
                return Err(refuse("exceeds_limits", format!("The PDF has {lines} text lines, over the {} elements requested.", spec.max_elements)));
            }
            Ok(Screened {
                detected: super::PDF_MIME,
                pages: Some(pages.len()),
                elements: lines,
                headings: toc.len(),
                links,
                tables: None,
                images,
                losses,
            })
        }
    }
}

/// Escape text so Markdown shows it literally.
pub(in crate::resources) fn escape(line: &str) -> String {
    let t = line.trim();
    let mut out = String::with_capacity(t.len() + 8);
    for (i, c) in t.chars().enumerate() {
        let lead = i == 0 && matches!(c, '-' | '+' | '=');
        if lead || matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '#' | '|' | '~' | '&' | '!') {
            out.push('\\');
        }
        out.push(c);
    }
    // "1. text" or "1) text" would start an ordered list.
    let digits = out.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 && matches!(out[digits..].chars().next(), Some('.' | ')')) {
        out.insert(digits, '\\');
    }
    out
}

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn pdf_to_markdown(doc: &Document) -> Result<String, Refusal> {
    let texts = page_texts(doc)?;
    let toc = doc.get_toc().map(|t| t.toc).unwrap_or_default();
    let mut next = 0usize;
    let mut out = String::new();
    let mut para: Vec<String> = Vec::new();
    let flush = |out: &mut String, para: &mut Vec<String>| {
        if !para.is_empty() {
            out.push_str(&para.join("\n"));
            out.push_str("\n\n");
            para.clear();
        }
    };
    for ((_, id), text) in doc.get_pages().iter().zip(texts) {
        for line in text.lines() {
            let l = norm(line);
            if l.is_empty() {
                continue;
            }
            if next < toc.len() && norm(&toc[next].title) == l {
                flush(&mut out, &mut para);
                out.push_str(&"#".repeat(toc[next].level.clamp(1, 6)));
                out.push(' ');
                out.push_str(&escape(&l));
                out.push_str("\n\n");
                next += 1;
            } else {
                para.push(escape(&l));
            }
        }
        flush(&mut out, &mut para);
        let uris: Vec<String> = page_uris(doc, *id)
            .into_iter()
            .filter(|u| !u.is_empty() && u.len() <= 2000 && !u.chars().any(|c| c.is_whitespace() || c == '<' || c == '>'))
            .collect();
        if !uris.is_empty() {
            let list: Vec<String> = uris.iter().map(|u| format!("<{u}>")).collect();
            out.push_str(&format!("Links: {}\n\n", list.join(" ")));
        }
    }
    Ok(out.trim_end().to_owned() + "\n")
}

/// Produce the target from the pinned source (see the module docs).
pub(in crate::resources) fn produce(spec: &Spec, bytes: &[u8], limits: &Limits) -> Result<Produced, Refusal> {
    let screened = screen(spec, bytes, limits)?;
    let out = match spec.profile {
        Profile::MarkdownToPdf => {
            let text = markdown_source(bytes)?;
            let parsed = markdown::parse(text);
            let laid = markdown::layout(&parsed);
            let title = spec.title.clone().or_else(|| laid.headings.first().map(|h| h.title.clone())).unwrap_or_else(|| "Document".into());
            pdf::write(&title, &laid.pages, &laid.headings)
        }
        Profile::PdfToMarkdown => pdf_to_markdown(&load_pdf(bytes)?)?.into_bytes(),
        Profile::MarkdownToDocx => {
            return Err(refuse("producer_error", "Markdown to DOCX is not qualified on this platform."));
        }
    };
    if out.len() > limits.max_output_bytes {
        return Err(refuse("exceeds_limits", format!("The output is {} bytes, over the {}-byte limit.", out.len(), limits.max_output_bytes)));
    }
    Ok(Produced {
        bytes: out,
        summary: json!({"sourcePages":if spec.profile == Profile::PdfToMarkdown { screened.pages } else { None },
            "outputPages":if spec.profile == Profile::MarkdownToPdf { screened.pages } else { None },
            "elements":screened.elements,"headings":screened.headings,"links":screened.links,
            "tables":screened.tables,"images":screened.images}),
        losses: screened.losses,
    })
}

#[cfg(test)]
mod tests {
    use super::super::tests::spec;
    use super::*;

    #[test]
    fn escapes_markdown_syntax() {
        assert_eq!(escape("# not a heading"), "\\# not a heading");
        assert_eq!(escape("1. not a list"), "1\\. not a list");
        assert_eq!(escape("- dash *x* [y]"), "\\- dash \\*x\\* \\[y\\]");
    }

    #[test]
    fn refuses_active_encrypted_and_foreign_input() {
        let s = spec(Profile::MarkdownToPdf);
        let l = super::super::DEFAULT_LIMITS;
        assert_eq!(screen(&s, b"<script>alert(1)</script>", &l).err().unwrap().reason, "active_content");
        assert_eq!(screen(&s, b"[x](javascript:alert(1))", &l).err().unwrap().reason, "active_content");
        assert_eq!(screen(&s, &[0xff, 0xfe, 0x00], &l).err().unwrap().reason, "invalid_encoding");
        assert_eq!(screen(&s, b"%PDF-1.7", &l).err().unwrap().reason, "unsupported_input");
        let p = spec(Profile::PdfToMarkdown);
        assert_eq!(screen(&p, b"# md", &l).err().unwrap().reason, "unsupported_input");
        assert_eq!(screen(&p, b"%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >>", &l).err().unwrap().reason, "encrypted_input");
    }

    #[test]
    fn converts_markdown_to_pdf_and_back() {
        let md = "# Report\n\nFirst paragraph with a [link](https://example.test/a).\n\n## Costs\n\n| Item | Cost |\n|---|---|\n| Café | 1,20 € |\n";
        let l = super::super::DEFAULT_LIMITS;
        let p = produce(&spec(Profile::MarkdownToPdf), md.as_bytes(), &l).ok().unwrap();
        assert!(p.bytes.starts_with(b"%PDF-1.7"));
        let back = produce(&spec(Profile::PdfToMarkdown), &p.bytes, &l).ok().unwrap();
        let text = String::from_utf8(back.bytes).unwrap();
        assert!(text.contains("# Report"), "{text}");
        assert!(text.contains("# Costs"), "{text}");
        assert!(text.contains("Café"), "{text}");
        assert!(text.contains("<https://example.test/a>"), "{text}");
    }

    #[test]
    fn refuses_an_image_only_pdf() {
        let blank = pdf::write("Blank", &[pdf::Page::default()], &[]);
        let r = screen(&spec(Profile::PdfToMarkdown), &blank, &super::super::DEFAULT_LIMITS);
        assert_eq!(r.err().unwrap().reason, "image_only_pdf");
    }
}
