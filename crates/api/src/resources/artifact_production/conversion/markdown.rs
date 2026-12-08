//! Cowork 23e (ADR-0238 addendum): the producer's Markdown reader and page layout.
//!
//! CommonMark (with tables and task lists) is read into blocks — headings, paragraphs and list
//! items, code, rules and tables — and laid out onto A4 pages for [`super::pdf`]. What the PDF
//! cannot carry is stated as a loss per element instead of being dropped silently: images (the
//! lane fetches nothing, so only the alt text is shown), raw HTML, links that are not absolute
//! `http`, `https` or `mailto` targets, and characters without a glyph in the standard faces.
use super::Loss;
use super::pdf::{self, Face, Heading, Line, Link, PAGE_H, PAGE_W, Page, Span};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

pub(in crate::resources) fn options() -> Options {
    Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS
}

#[derive(Clone, Debug)]
struct Inline {
    text: String,
    face: Face,
    link: Option<String>,
}

#[derive(Debug)]
enum Block {
    Heading { level: usize, text: String },
    Para { inlines: Vec<Inline>, indent: f32, prefix: Option<String> },
    Code { text: String, indent: f32 },
    Rule,
    Table { rows: Vec<Vec<String>>, header: bool },
}

/// The source as the producer read it.
pub(in crate::resources) struct Parsed {
    blocks: Vec<Block>,
    pub losses: Vec<Loss>,
    pub headings: usize,
    pub links: usize,
    pub tables: usize,
    pub images: usize,
}

impl Parsed {
    pub(in crate::resources) fn elements(&self) -> usize {
        self.blocks.len()
    }
}

/// Whether a link target is one the PDF annotates.
pub(in crate::resources) fn annotatable(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    (l.starts_with("https://") || l.starts_with("http://") || l.starts_with("mailto:"))
        && url.len() <= 2000
        && url.bytes().all(|b| (0x21..0x7F).contains(&b))
}

/// Read `src` into blocks (see the module docs).
pub(in crate::resources) fn parse(src: &str) -> Parsed {
    let mut p = Parsed { blocks: Vec::new(), losses: Vec::new(), headings: 0, links: 0, tables: 0, images: 0 };
    let mut cur: Option<Vec<Inline>> = None;
    let mut prefix: Option<String> = None;
    let mut heading: Option<(usize, String)> = None;
    let mut code: Option<String> = None;
    let mut table: Option<(Vec<Vec<String>>, bool)> = None;
    let mut cell: Option<String> = None;
    let mut image: Option<String> = None;
    let mut link: Option<String> = None;
    let (mut bold, mut italic) = (0u32, 0u32);
    let mut lists: Vec<Option<u64>> = Vec::new();
    let mut quotes = 0usize;
    let mut html = 0usize;
    let indent = |lists: &Vec<Option<u64>>, quotes: usize| (lists.len().saturating_sub(1) + quotes) as f32 * 18.0;
    fn flush(p: &mut Parsed, cur: &mut Option<Vec<Inline>>, prefix: &mut Option<String>, indent: f32) {
        if let Some(inlines) = cur.take() {
            if inlines.iter().any(|i| !i.text.trim().is_empty()) || prefix.is_some() {
                p.blocks.push(Block::Para { inlines, indent, prefix: prefix.take() });
            }
        }
        *prefix = None;
    }
    let face = |bold: u32, italic: u32| if bold > 0 { Face::Bold } else if italic > 0 { Face::Italic } else { Face::Regular };
    for ev in Parser::new_ext(src, options()) {
        match ev {
            Event::Start(Tag::Heading { level, .. }) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                heading = Some((level as usize, String::new()));
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((level, text)) = heading.take() {
                    p.headings += 1;
                    p.blocks.push(Block::Heading { level, text: text.trim().to_owned() });
                }
            }
            Event::Start(Tag::Paragraph) => {
                if cur.is_none() {
                    cur = Some(Vec::new());
                }
            }
            Event::End(TagEnd::Paragraph) | Event::End(TagEnd::Item) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
            }
            Event::Start(Tag::List(start)) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                lists.push(start);
            }
            Event::End(TagEnd::List(_)) => {
                lists.pop();
            }
            Event::Start(Tag::Item) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                prefix = Some(match lists.last_mut() {
                    Some(Some(n)) => {
                        let s = format!("{n}. ");
                        *n += 1;
                        s
                    }
                    _ => "\u{2022} ".to_owned(),
                });
                cur = Some(Vec::new());
            }
            Event::Start(Tag::BlockQuote(_)) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                quotes += 1;
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                quotes = quotes.saturating_sub(1);
            }
            Event::Start(Tag::CodeBlock(_)) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                code = Some(String::new());
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some(text) = code.take() {
                    p.blocks.push(Block::Code { text, indent: indent(&lists, quotes) });
                }
            }
            Event::Start(Tag::Table(_)) => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                p.tables += 1;
                table = Some((Vec::new(), false));
            }
            Event::End(TagEnd::Table) => {
                if let Some((rows, header)) = table.take() {
                    p.blocks.push(Block::Table { rows, header });
                }
            }
            Event::Start(Tag::TableHead) | Event::Start(Tag::TableRow) => {
                if let Some((rows, _)) = table.as_mut() {
                    rows.push(Vec::new());
                }
            }
            Event::End(TagEnd::TableHead) => {
                if let Some((_, header)) = table.as_mut() {
                    *header = true;
                }
            }
            Event::Start(Tag::TableCell) => cell = Some(String::new()),
            Event::End(TagEnd::TableCell) => {
                if let (Some(c), Some((rows, _))) = (cell.take(), table.as_mut()) {
                    if let Some(r) = rows.last_mut() {
                        r.push(c.trim().to_owned());
                    }
                }
            }
            Event::Start(Tag::Emphasis) => italic += 1,
            Event::End(TagEnd::Emphasis) => italic = italic.saturating_sub(1),
            Event::Start(Tag::Strong) => bold += 1,
            Event::End(TagEnd::Strong) => bold = bold.saturating_sub(1),
            Event::Start(Tag::Link { dest_url, .. }) => {
                p.links += 1;
                if annotatable(&dest_url) {
                    link = Some(dest_url.to_string());
                } else {
                    p.losses.push(Loss::new(
                        "link_not_annotated",
                        format!("link {}", p.links),
                        format!("“{dest_url}” is not an absolute http, https or mailto target; its text is kept without a link."),
                    ));
                }
            }
            Event::End(TagEnd::Link) => link = None,
            Event::Start(Tag::Image { dest_url, .. }) => {
                p.images += 1;
                p.losses.push(Loss::new(
                    "image_not_embedded",
                    format!("image {}", p.images),
                    format!("“{dest_url}” is not fetched or embedded (the lane is network-denied); its alt text is shown instead."),
                ));
                image = Some(String::new());
            }
            Event::End(TagEnd::Image) => {
                if let Some(alt) = image.take() {
                    let shown = format!("[Image: {}]", alt.trim());
                    push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, &shown, Face::Italic, None);
                }
            }
            Event::Html(h) | Event::InlineHtml(h) => {
                if !h.trim().is_empty() {
                    html += 1;
                    p.losses.push(Loss::new("raw_html_dropped", format!("html {html}"), "Raw HTML is not rendered into the PDF.".into()));
                }
            }
            Event::Text(t) => {
                if let Some(alt) = image.as_mut() {
                    alt.push_str(&t);
                } else {
                    push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, &t, face(bold, italic), link.clone());
                }
            }
            Event::Code(t) => {
                if let Some(alt) = image.as_mut() {
                    alt.push_str(&t);
                } else {
                    push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, &t, Face::Mono, link.clone());
                }
            }
            Event::SoftBreak => push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, " ", face(bold, italic), link.clone()),
            Event::HardBreak => push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, "\n", face(bold, italic), None),
            Event::TaskListMarker(done) => {
                push_text(&mut cell, &mut heading, &mut code, &mut cur, &prefix, if done { "[x] " } else { "[ ] " }, Face::Mono, None)
            }
            Event::Rule => {
                flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
                p.blocks.push(Block::Rule);
            }
            _ => {}
        }
    }
    flush(&mut p, &mut cur, &mut prefix, indent(&lists, quotes));
    p
}

#[allow(clippy::too_many_arguments)]
fn push_text(
    cell: &mut Option<String>,
    heading: &mut Option<(usize, String)>,
    code: &mut Option<String>,
    cur: &mut Option<Vec<Inline>>,
    _prefix: &Option<String>,
    t: &str,
    face: Face,
    link: Option<String>,
) {
    if let Some(c) = cell.as_mut() {
        c.push_str(if t == "\n" { " " } else { t });
    } else if let Some((_, h)) = heading.as_mut() {
        h.push_str(if t == "\n" { " " } else { t });
    } else if let Some(c) = code.as_mut() {
        c.push_str(t);
    } else {
        cur.get_or_insert_with(Vec::new).push(Inline { text: t.to_owned(), face, link });
    }
}

const MARGIN: f32 = 56.0;
const MEASURE: f32 = PAGE_W - 2.0 * MARGIN;

/// The laid-out document.
pub(in crate::resources) struct Laid {
    pub pages: Vec<Page>,
    pub headings: Vec<Heading>,
    pub losses: Vec<Loss>,
}

struct Cursor {
    pages: Vec<Page>,
    y: f32,
}

impl Cursor {
    fn need(&mut self, h: f32) {
        if self.y - h < MARGIN && !self.pages.last().is_some_and(|p| p.lines.is_empty() && p.boxes.is_empty()) {
            self.pages.push(Page::default());
            self.y = PAGE_H - MARGIN;
        }
    }
    fn page(&mut self) -> &mut Page {
        self.pages.last_mut().expect("a page")
    }
}

struct Token {
    bytes: Vec<u8>,
    face: Face,
    link: Option<String>,
    space: bool,
    newline: bool,
}

/// Split inlines into words and spaces, encoded; missing glyphs are collected.
fn tokens(inlines: &[Inline], missing: &mut Vec<char>) -> Vec<Token> {
    let mut out = Vec::new();
    for i in inlines {
        if i.text == "\n" {
            out.push(Token { bytes: vec![], face: i.face, link: None, space: false, newline: true });
            continue;
        }
        let mut word = String::new();
        let emit = |w: &mut String, space: bool, out: &mut Vec<Token>, missing: &mut Vec<char>| {
            if !w.is_empty() {
                let (bytes, m) = pdf::encode(w);
                for c in m {
                    if !missing.contains(&c) {
                        missing.push(c);
                    }
                }
                out.push(Token { bytes, face: i.face, link: i.link.clone(), space: false, newline: false });
                w.clear();
            }
            if space {
                out.push(Token { bytes: b" ".to_vec(), face: i.face, link: i.link.clone(), space: true, newline: false });
            }
        };
        for c in i.text.chars() {
            if c.is_whitespace() {
                emit(&mut word, true, &mut out, missing);
            } else {
                word.push(c);
            }
        }
        emit(&mut word, false, &mut out, missing);
    }
    out
}

/// Break tokens into lines no wider than `width`.
fn wrap(tokens: Vec<Token>, size: f32, width: f32) -> Vec<Vec<Token>> {
    let mut lines: Vec<Vec<Token>> = vec![Vec::new()];
    let mut w = 0.0f32;
    for t in tokens {
        if t.newline {
            lines.push(Vec::new());
            w = 0.0;
            continue;
        }
        let tw = pdf::measure(t.face, &t.bytes, size);
        let line = lines.last_mut().expect("a line");
        if t.space {
            if !line.is_empty() {
                line.push(t);
                w += tw;
            }
            continue;
        }
        if w + tw <= width || line.is_empty() && tw <= width {
            line.push(t);
            w += tw;
            continue;
        }
        // Drop trailing spaces, then start a new line (splitting a word wider than the line).
        while line.last().is_some_and(|x| x.space) {
            line.pop();
        }
        if tw <= width {
            lines.push(vec![t]);
            w = tw;
            continue;
        }
        if !line.is_empty() {
            lines.push(Vec::new());
        }
        let mut chunk = Vec::new();
        let mut cw = 0.0;
        for b in t.bytes {
            let bw = pdf::measure(t.face, &[b], size);
            if cw + bw > width && !chunk.is_empty() {
                lines.last_mut().expect("a line").push(Token { bytes: std::mem::take(&mut chunk), face: t.face, link: t.link.clone(), space: false, newline: false });
                lines.push(Vec::new());
                cw = 0.0;
            }
            chunk.push(b);
            cw += bw;
        }
        lines.last_mut().expect("a line").push(Token { bytes: chunk, face: t.face, link: t.link.clone(), space: false, newline: false });
        w = cw;
    }
    for l in &mut lines {
        while l.last().is_some_and(|x| x.space) {
            l.pop();
        }
    }
    lines.retain(|l| !l.is_empty());
    lines
}

/// Place one wrapped line at (`x`, cursor y) and record its link rectangles.
fn place(c: &mut Cursor, x: f32, line: Vec<Token>, size: f32) {
    let y = c.y;
    let mut spans: Vec<Span> = Vec::new();
    let mut links: Vec<Link> = Vec::new();
    let mut at = x;
    for t in line {
        let tw = pdf::measure(t.face, &t.bytes, size);
        if let Some(u) = &t.link {
            match links.last_mut() {
                Some(l) if l.uri == *u && (l.rect[2] - at).abs() < 0.01 => l.rect[2] = at + tw,
                _ if !t.space => links.push(Link { rect: [at, y - 3.0, at + tw, y + size], uri: u.clone() }),
                _ => {}
            }
        }
        at += tw;
        match spans.last_mut() {
            Some(s) if s.face == t.face => s.bytes.extend_from_slice(&t.bytes),
            _ => spans.push(Span { face: t.face, size, bytes: t.bytes }),
        }
    }
    let page = c.page();
    page.lines.push(Line { x, y, spans });
    page.links.extend(links);
}

fn missing_loss(losses: &mut Vec<Loss>, element: String, missing: &[char]) {
    if missing.is_empty() {
        return;
    }
    let shown: Vec<String> = missing.iter().take(20).map(|c| format!("{c} (U+{:04X})", *c as u32)).collect();
    losses.push(Loss::new(
        "missing_glyph",
        element,
        format!("No glyph in the standard PDF faces for {}; each is shown as “?”.", shown.join(", ")),
    ));
}

/// Lay out parsed blocks onto pages.
pub(in crate::resources) fn layout(parsed: &Parsed) -> Laid {
    let mut c = Cursor { pages: vec![Page::default()], y: PAGE_H - MARGIN };
    let mut headings = Vec::new();
    let mut losses = Vec::new();
    let (mut n_head, mut n_para, mut n_code, mut n_table) = (0, 0, 0, 0);
    for b in &parsed.blocks {
        match b {
            Block::Heading { level, text } => {
                n_head += 1;
                let size = [20.0, 16.0, 14.0, 12.0, 12.0, 12.0][(*level).clamp(1, 6) - 1];
                let lead = size * 1.3;
                let mut missing = Vec::new();
                let lines = wrap(tokens(&[Inline { text: text.clone(), face: Face::Bold, link: None }], &mut missing), size, MEASURE);
                c.y -= 8.0;
                c.need(lead * lines.len().min(2) as f32 + 30.0);
                headings.push(Heading { title: text.clone(), page: c.pages.len() - 1, y: c.y });
                for l in lines {
                    c.need(lead);
                    c.y -= size;
                    place(&mut c, MARGIN, l, size);
                    c.y -= lead - size;
                }
                c.y -= 4.0;
                missing_loss(&mut losses, format!("heading {n_head}"), &missing);
            }
            Block::Para { inlines, indent, prefix } => {
                n_para += 1;
                let (size, lead) = (11.0, 15.0);
                let mut missing = Vec::new();
                let hang = match prefix {
                    Some(p) => pdf::measure(Face::Regular, &pdf::encode(p).0, size),
                    None => 0.0,
                };
                let x = MARGIN + indent + hang;
                let lines = wrap(tokens(inlines, &mut missing), size, MEASURE - indent - hang);
                for (i, l) in lines.into_iter().enumerate() {
                    c.need(lead);
                    c.y -= size;
                    if i == 0 {
                        if let Some(p) = prefix {
                            let pl = vec![Token { bytes: pdf::encode(p).0, face: Face::Regular, link: None, space: false, newline: false }];
                            place(&mut c, MARGIN + indent, pl, size);
                        }
                    }
                    place(&mut c, x, l, size);
                    c.y -= lead - size;
                }
                c.y -= 6.0;
                missing_loss(&mut losses, format!("paragraph {n_para}"), &missing);
            }
            Block::Code { text, indent } => {
                n_code += 1;
                let (size, lead) = (9.5, 12.0);
                let mut missing = Vec::new();
                let per = ((MEASURE - indent) / (0.6 * size)).floor().max(1.0) as usize;
                for raw in text.trim_end_matches('\n').split('\n') {
                    let chars: Vec<char> = raw.chars().collect();
                    let pieces: Vec<String> = if chars.is_empty() { vec![String::new()] } else { chars.chunks(per).map(|ch| ch.iter().collect()).collect() };
                    for piece in pieces {
                        c.need(lead);
                        c.y -= size;
                        let (bytes, m) = pdf::encode(&piece);
                        missing.extend(m.into_iter().filter(|x| !missing.contains(x)).collect::<Vec<_>>());
                        if !bytes.is_empty() {
                            place(&mut c, MARGIN + indent, vec![Token { bytes, face: Face::Mono, link: None, space: false, newline: false }], size);
                        }
                        c.y -= lead - size;
                    }
                }
                c.y -= 6.0;
                missing_loss(&mut losses, format!("code block {n_code}"), &missing);
            }
            Block::Rule => {
                c.need(12.0);
                c.y -= 6.0;
                let y = c.y;
                c.page().boxes.push([MARGIN, y, MEASURE, 0.0]);
                c.y -= 8.0;
            }
            Block::Table { rows, header } => {
                n_table += 1;
                let cols = rows.iter().map(Vec::len).max().unwrap_or(1).max(1);
                let cw = MEASURE / cols as f32;
                let (size, lead) = (10.0, 13.0);
                let mut missing = Vec::new();
                c.y -= 4.0;
                for (ri, row) in rows.iter().enumerate() {
                    let face = if *header && ri == 0 { Face::Bold } else { Face::Regular };
                    let cells: Vec<Vec<Vec<Token>>> = (0..cols)
                        .map(|ci| {
                            let text = row.get(ci).cloned().unwrap_or_default();
                            wrap(tokens(&[Inline { text, face, link: None }], &mut missing), size, cw - 8.0)
                        })
                        .collect();
                    let n = cells.iter().map(Vec::len).max().unwrap_or(1).max(1);
                    let h = n as f32 * lead + 6.0;
                    c.need(h);
                    let top = c.y;
                    for (ci, lines) in cells.into_iter().enumerate() {
                        let x = MARGIN + ci as f32 * cw;
                        c.page().boxes.push([x, top - h, cw, h]);
                        c.y = top - 3.0;
                        for l in lines {
                            c.y -= size;
                            place(&mut c, x + 4.0, l, size);
                            c.y -= lead - size;
                        }
                    }
                    c.y = top - h;
                }
                c.y -= 8.0;
                missing_loss(&mut losses, format!("table {n_table}"), &missing);
            }
        }
    }
    Laid { pages: c.pages, headings, losses }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "# Title\n\nSome *styled* **text** with a [link](https://example.test/a) and [rel](./x.md).\n\n\
        - one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n![chart](https://img.test/c.png)\n\n<b>raw</b>\n\n```\ncode\n```\n";

    #[test]
    fn reads_blocks_and_states_losses() {
        let p = parse(DOC);
        assert_eq!((p.headings, p.links, p.tables, p.images), (1, 2, 1, 1));
        let kinds: Vec<&str> = p.losses.iter().map(|l| l.kind).collect();
        assert!(kinds.contains(&"link_not_annotated"));
        assert!(kinds.contains(&"image_not_embedded"));
        assert!(kinds.contains(&"raw_html_dropped"));
    }

    #[test]
    fn lays_out_pages_with_links_and_headings() {
        let long = format!("# Long\n\n{}", "word ".repeat(4000));
        let laid = layout(&parse(&long));
        assert!(laid.pages.len() > 1);
        assert_eq!(laid.headings.len(), 1);
        let laid = layout(&parse(DOC));
        assert_eq!(laid.pages[0].links.len(), 1);
        assert_eq!(laid.pages[0].links[0].uri, "https://example.test/a");
        let cjk = layout(&parse("Plain 漢字 text\n"));
        assert_eq!(cjk.losses[0].kind, "missing_glyph");
    }
}
