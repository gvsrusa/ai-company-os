//! Cowork 23e (ADR-0238 addendum): the producer's PDF writer.
//!
//! A small, deterministic PDF 1.7 writer for laid-out Markdown: the four standard Type 1 faces
//! (Helvetica, Helvetica-Bold, Helvetica-Oblique, Courier) in WinAnsiEncoding, one `BT … ET` text
//! object per laid-out line, URI link annotations, a flat outline of the headings and an info
//! dictionary. It embeds no font, image or script and writes no date or random identifier, so
//! the same layout always yields the same bytes. A character outside WinAnsiEncoding has no glyph
//! in these faces: the layout replaces it with `?` and the caller states the loss.

/// A text face of the writer.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum Face {
    Regular,
    Bold,
    Italic,
    Mono,
}

impl Face {
    fn resource(self) -> &'static str {
        match self {
            Self::Regular => "F1",
            Self::Bold => "F2",
            Self::Italic => "F3",
            Self::Mono => "F4",
        }
    }
}

/// Unicode → WinAnsiEncoding (Windows-1252) byte, or `None` when the faces have no glyph.
pub(in crate::resources) fn win_ansi(c: char) -> Option<u8> {
    let u = c as u32;
    match u {
        0x20..=0x7E | 0xA0..=0xFF => Some(u as u8),
        _ => Some(match u {
            0x20AC => 0x80,
            0x201A => 0x82,
            0x0192 => 0x83,
            0x201E => 0x84,
            0x2026 => 0x85,
            0x2020 => 0x86,
            0x2021 => 0x87,
            0x02C6 => 0x88,
            0x2030 => 0x89,
            0x0160 => 0x8A,
            0x2039 => 0x8B,
            0x0152 => 0x8C,
            0x017D => 0x8E,
            0x2018 => 0x91,
            0x2019 => 0x92,
            0x201C => 0x93,
            0x201D => 0x94,
            0x2022 => 0x95,
            0x2013 => 0x96,
            0x2014 => 0x97,
            0x02DC => 0x98,
            0x2122 => 0x99,
            0x0161 => 0x9A,
            0x203A => 0x9B,
            0x0153 => 0x9C,
            0x017E => 0x9E,
            0x0178 => 0x9F,
            _ => return None,
        }),
    }
}

/// Helvetica advance widths (1/1000 em) for 0x20–0x7E.
const HELVETICA: [u16; 95] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
    222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
/// Helvetica-Bold advance widths (1/1000 em) for 0x20–0x7E.
const HELVETICA_BOLD: [u16; 95] = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667,
    611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556,
    278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/// Width of one encoded byte in 1/1000 em. Bytes above 0x7E use a conservative upper bound so a
/// line never overruns its measure.
fn width(face: Face, b: u8) -> u32 {
    match face {
        Face::Mono => 600,
        _ if (0x20..=0x7E).contains(&b) => {
            let t = if face == Face::Bold { &HELVETICA_BOLD } else { &HELVETICA };
            u32::from(t[(b - 0x20) as usize])
        }
        _ => match b {
            0x85 | 0x89 | 0x8C | 0x97 | 0x99 | 0xC6 => 1000,
            _ => 778,
        },
    }
}

/// Encode `s` for a face; characters without a glyph become `?` and are returned.
pub(in crate::resources) fn encode(s: &str) -> (Vec<u8>, Vec<char>) {
    let mut out = Vec::with_capacity(s.len());
    let mut missing = Vec::new();
    for c in s.chars() {
        match win_ansi(c) {
            Some(b) => out.push(b),
            None if c == '\t' => out.push(b' '),
            None => {
                out.push(b'?');
                if !missing.contains(&c) {
                    missing.push(c);
                }
            }
        }
    }
    (out, missing)
}

/// Width of encoded bytes at `size` points.
pub(in crate::resources) fn measure(face: Face, bytes: &[u8], size: f32) -> f32 {
    bytes.iter().map(|b| width(face, *b)).sum::<u32>() as f32 * size / 1000.0
}

/// A piece of text on a line, already encoded.
pub(in crate::resources) struct Span {
    pub face: Face,
    pub size: f32,
    pub bytes: Vec<u8>,
}

/// One laid-out line: its spans start at `x` on baseline `y`.
pub(in crate::resources) struct Line {
    pub x: f32,
    pub y: f32,
    pub spans: Vec<Span>,
}

pub(in crate::resources) struct Link {
    pub rect: [f32; 4],
    pub uri: String,
}

#[derive(Default)]
pub(in crate::resources) struct Page {
    pub lines: Vec<Line>,
    /// Stroked rectangles and rules: `[x, y, w, h]` (h = 0 draws a horizontal rule).
    pub boxes: Vec<[f32; 4]>,
    pub links: Vec<Link>,
}

pub(in crate::resources) struct Heading {
    pub title: String,
    pub page: usize,
    pub y: f32,
}

pub(in crate::resources) const PAGE_W: f32 = 595.0;
pub(in crate::resources) const PAGE_H: f32 = 842.0;

fn num(v: f32) -> String {
    let r = (v * 100.0).round() / 100.0;
    if r == r.trunc() { format!("{}", r as i64) } else { format!("{r:.2}") }
}

/// A PDF literal string of raw bytes.
fn literal(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 2);
    out.push(b'(');
    for &b in bytes {
        match b {
            b'(' | b')' | b'\\' => {
                out.push(b'\\');
                out.push(b);
            }
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\n' => out.extend_from_slice(b"\\n"),
            _ => out.push(b),
        }
    }
    out.push(b')');
    out
}

/// A PDF text string (UTF-16BE with its byte order mark), as a hex string.
fn text_string(s: &str) -> String {
    let mut h = String::from("<FEFF");
    for u in s.encode_utf16() {
        h.push_str(&format!("{u:04X}"));
    }
    h.push('>');
    h
}

fn content(page: &Page) -> Vec<u8> {
    let mut c = Vec::new();
    if !page.boxes.is_empty() {
        c.extend_from_slice(b"0.6 w 0.55 G\n");
        for [x, y, w, h] in &page.boxes {
            if *h == 0.0 {
                c.extend_from_slice(format!("{} {} m {} {} l S\n", num(*x), num(*y), num(x + w), num(*y)).as_bytes());
            } else {
                c.extend_from_slice(format!("{} {} {} {} re S\n", num(*x), num(*y), num(*w), num(*h)).as_bytes());
            }
        }
    }
    for line in &page.lines {
        c.extend_from_slice(format!("BT {} {} Td", num(line.x), num(line.y)).as_bytes());
        let mut current: Option<(Face, f32)> = None;
        for s in &line.spans {
            if current != Some((s.face, s.size)) {
                c.extend_from_slice(format!(" /{} {} Tf", s.face.resource(), num(s.size)).as_bytes());
                current = Some((s.face, s.size));
            }
            c.push(b' ');
            c.extend_from_slice(&literal(&s.bytes));
            c.extend_from_slice(b" Tj");
        }
        c.extend_from_slice(b" ET\n");
    }
    c
}

/// Serialize laid-out pages into a PDF.
pub(in crate::resources) fn write(title: &str, pages: &[Page], headings: &[Heading]) -> Vec<u8> {
    // Object numbers: 1 catalog, 2 pages, 3–6 fonts, 7 info, 8 outlines root, then the outline
    // items, then per page: page, content, its annotations.
    let mut objects: Vec<Vec<u8>> = Vec::new();
    let n_fixed = 8;
    let first_item = n_fixed + 1;
    let first_page = first_item + headings.len();
    let mut page_ids = Vec::new();
    let mut next = first_page;
    for p in pages {
        page_ids.push(next);
        next += 2 + p.links.len();
    }
    let kids: Vec<String> = page_ids.iter().map(|id| format!("{id} 0 R")).collect();
    let outlines = if headings.is_empty() { String::new() } else { " /Outlines 8 0 R /PageMode /UseOutlines".into() };
    objects.push(format!("<< /Type /Catalog /Pages 2 0 R{outlines} >>").into_bytes());
    objects.push(format!("<< /Type /Pages /Kids [{}] /Count {} >>", kids.join(" "), pages.len()).into_bytes());
    for base in ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Courier"] {
        objects.push(format!("<< /Type /Font /Subtype /Type1 /BaseFont /{base} /Encoding /WinAnsiEncoding >>").into_bytes());
    }
    objects.push(format!("<< /Title {} /Producer {} >>", text_string(title), text_string(super::PRODUCER_BUILD)).into_bytes());
    if headings.is_empty() {
        objects.push(b"<< /Type /Outlines /Count 0 >>".to_vec());
    } else {
        objects.push(
            format!("<< /Type /Outlines /First {first_item} 0 R /Last {} 0 R /Count {} >>", first_item + headings.len() - 1, headings.len())
                .into_bytes(),
        );
    }
    for (i, h) in headings.iter().enumerate() {
        let id = first_item + i;
        let mut d = format!("<< /Title {} /Parent 8 0 R", text_string(&h.title));
        if i > 0 {
            d.push_str(&format!(" /Prev {} 0 R", id - 1));
        }
        if i + 1 < headings.len() {
            d.push_str(&format!(" /Next {} 0 R", id + 1));
        }
        d.push_str(&format!(" /Dest [{} 0 R /XYZ 0 {} 0] >>", page_ids[h.page.min(page_ids.len() - 1)], num(h.y)));
        objects.push(d.into_bytes());
    }
    for (p, id) in pages.iter().zip(&page_ids) {
        let annots: Vec<String> = (0..p.links.len()).map(|k| format!("{} 0 R", id + 2 + k)).collect();
        let annots = if annots.is_empty() { String::new() } else { format!(" /Annots [{}]", annots.join(" ")) };
        objects.push(
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {} {}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents {} 0 R{annots} >>",
                num(PAGE_W),
                num(PAGE_H),
                id + 1
            )
            .into_bytes(),
        );
        let body = content(p);
        let mut s = format!("<< /Length {} >>\nstream\n", body.len()).into_bytes();
        s.extend_from_slice(&body);
        s.extend_from_slice(b"\nendstream");
        objects.push(s);
        for l in &p.links {
            let [x0, y0, x1, y1] = l.rect;
            let mut a = format!(
                "<< /Type /Annot /Subtype /Link /Rect [{} {} {} {}] /Border [0 0 0] /A << /S /URI /URI ",
                num(x0),
                num(y0),
                num(x1),
                num(y1)
            )
            .into_bytes();
            a.extend_from_slice(&literal(l.uri.as_bytes()));
            a.extend_from_slice(b" >> >>");
            objects.push(a);
        }
    }
    let mut out: Vec<u8> = b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec();
    let mut offsets = Vec::with_capacity(objects.len());
    for (i, o) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", i + 1).as_bytes());
        out.extend_from_slice(o);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
    for o in offsets {
        out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {} /Root 1 0 R /Info 7 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes(),
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_win_ansi_and_reports_missing_glyphs() {
        let (b, missing) = encode("café – “ok” € 漢");
        assert_eq!(missing, vec!['漢']);
        assert!(b.contains(&0xE9) && b.contains(&0x96) && b.contains(&0x80));
        assert_eq!(*b.last().unwrap(), b'?');
    }

    #[test]
    fn writes_a_pdf_that_an_independent_parser_opens() {
        let page = Page {
            lines: vec![Line { x: 56.0, y: 780.0, spans: vec![Span { face: Face::Bold, size: 12.0, bytes: b"Hello (world)".to_vec() }] }],
            boxes: vec![[56.0, 700.0, 100.0, 0.0]],
            links: vec![Link { rect: [56.0, 778.0, 120.0, 792.0], uri: "https://example.test/a".into() }],
        };
        let bytes = write("Title", &[page], &[Heading { title: "Hello".into(), page: 0, y: 792.0 }]);
        let doc = lopdf::Document::load_mem(&bytes).expect("loads");
        assert_eq!(doc.get_pages().len(), 1);
        assert!(doc.extract_text(&[1]).unwrap().contains("Hello (world)"));
        assert_eq!(doc.get_toc().unwrap().toc[0].title, "Hello");
        // Deterministic: same input, same bytes.
        let again = write("Title", &[Page::default()], &[]);
        assert_eq!(again, write("Title", &[Page::default()], &[]));
    }
}
