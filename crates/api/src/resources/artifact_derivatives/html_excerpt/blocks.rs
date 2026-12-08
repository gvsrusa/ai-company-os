//! Authorized HTML into numbered blocks of visible plain text.
//!
//! The document is read by a tolerant tokenizer; nothing is parsed into a DOM, fetched or run.
//! Removed entirely, subtree and all: `<head>`, scripts and anything executable or embedded
//! (`script`, `noscript`, `template`, `iframe`, `object`, `embed`, `applet`, `frame`), styles,
//! forms and every control **with its value** (`form`, `input`, `textarea`, `select`, `option`,
//! `button`, `datalist`, `output`), media (`img`, `svg`, `math`, `canvas`, `audio`, `video`,
//! `picture`), comments, and hidden content (`hidden`, `aria-hidden="true"`, inline
//! `display:none` / `visibility:hidden`). Links keep their text only; every attribute — and with
//! it every event handler, URL and inline style — is dropped. Each block-level element (headings,
//! paragraphs, list items, table rows, preformatted text…) becomes one block.
use super::super::inert::entity;
use crate::resources::sessions::lineage::sanitize;

/// Most blocks kept from one document, and characters kept per block.
pub(in crate::resources) const BLOCKS_MAX: usize = 2_000;
pub(in crate::resources) const BLOCK_CHARS: usize = 2_000;

#[cfg_attr(test, derive(Debug, PartialEq))]
pub(in crate::resources) struct Block {
    pub tag: String,
    pub text: String,
    pub truncated: bool,
}

#[cfg_attr(test, derive(Debug))]
pub(in crate::resources) struct Extract {
    pub blocks: Vec<Block>,
    pub truncated: bool,
    /// What was removed, as stable words (`scripts_removed`, `forms_removed`, …).
    pub removed: Vec<&'static str>,
}

const BLOCK_TAGS: &[&str] = &[
    "p",
    "div",
    "section",
    "article",
    "header",
    "footer",
    "main",
    "aside",
    "nav",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "li",
    "dt",
    "dd",
    "pre",
    "blockquote",
    "figcaption",
    "caption",
    "tr",
    "table",
    "ul",
    "ol",
    "dl",
    "hr",
    "address",
    "details",
    "summary",
    "figure",
    "body",
    "html",
    "legend",
];
const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];
/// Elements whose content is raw text up to their end tag.
const RAW: &[&str] = &[
    "script", "style", "textarea", "title", "xmp", "noscript", "noembed", "noframes",
];

fn removal(name: &str) -> Option<&'static str> {
    Some(match name {
        "script" | "noscript" | "template" | "iframe" | "object" | "embed" | "applet" | "frame"
        | "frameset" | "noembed" | "noframes" | "portal" => "scripts_removed",
        "style" | "link" | "meta" | "base" => "styles_removed",
        "form" | "input" | "textarea" | "select" | "option" | "optgroup" | "button"
        | "datalist" | "output" | "fieldset" | "label" | "keygen" => "forms_removed",
        "img" | "svg" | "math" | "canvas" | "audio" | "video" | "picture" | "source" | "track"
        | "map" | "area" => "media_removed",
        "head" | "title" | "dialog" => "hidden_removed",
        _ => return None,
    })
}

struct Tag {
    name: String,
    close: bool,
    self_closing: bool,
    attrs: Vec<(String, String)>,
    end: usize,
}

/// The tag starting at `at` (`s[at] == '<'`), or `None` when it is not a tag (text `<`).
fn tag(s: &str, at: usize) -> Option<Tag> {
    let b = s.as_bytes();
    let mut i = at + 1;
    let close = b.get(i) == Some(&b'/');
    if close {
        i += 1;
    }
    if !b.get(i).is_some_and(u8::is_ascii_alphabetic) {
        return None;
    }
    let start = i;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'-' || b[i] == b':') {
        i += 1;
    }
    let name = s[start..i].to_ascii_lowercase();
    let mut attrs = Vec::new();
    let mut self_closing = false;
    loop {
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        match b.get(i) {
            None => {
                return Some(Tag {
                    name,
                    close,
                    self_closing,
                    attrs,
                    end: b.len(),
                });
            }
            Some(b'>') => {
                return Some(Tag {
                    name,
                    close,
                    self_closing,
                    attrs,
                    end: i + 1,
                });
            }
            Some(b'/') => {
                self_closing = true;
                i += 1;
            }
            Some(_) => {
                let n0 = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'=' | b'>') {
                    if b[i] == b'/' && b.get(i + 1) == Some(&b'>') {
                        break;
                    }
                    i += 1;
                }
                let key = s[n0..i].to_ascii_lowercase();
                while i < b.len() && b[i].is_ascii_whitespace() {
                    i += 1;
                }
                let mut value = String::new();
                if b.get(i) == Some(&b'=') {
                    i += 1;
                    while i < b.len() && b[i].is_ascii_whitespace() {
                        i += 1;
                    }
                    match b.get(i) {
                        Some(q @ (b'"' | b'\'')) => {
                            let q = *q;
                            let v0 = i + 1;
                            i = v0;
                            while i < b.len() && b[i] != q {
                                i += 1;
                            }
                            value = s[v0..i.min(b.len())].to_owned();
                            i = (i + 1).min(b.len());
                        }
                        _ => {
                            let v0 = i;
                            while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                                i += 1;
                            }
                            value = s[v0..i].to_owned();
                        }
                    }
                }
                if key.is_empty() {
                    i += 1;
                } else {
                    attrs.push((key, value));
                }
            }
        }
    }
}

fn hidden(attrs: &[(String, String)]) -> bool {
    attrs.iter().any(|(k, v)| {
        let v = v.to_ascii_lowercase();
        let compact: String = v.chars().filter(|c| !c.is_whitespace()).collect();
        k == "hidden"
            || (k == "aria-hidden" && compact == "true")
            || (k == "type" && compact == "hidden")
            || (k == "style"
                && (compact.contains("display:none")
                    || compact.contains("visibility:hidden")
                    || compact.contains("content-visibility:hidden")))
    })
}

/// Where the subtree of `name` opened before `from` ends (after its end tag), counting nesting.
fn subtree_end(s: &str, lower: &str, name: &str, from: usize) -> usize {
    if RAW.contains(&name) {
        let close = format!("</{name}");
        return lower[from..].find(&close).map_or(s.len(), |e| {
            lower[from + e..]
                .find('>')
                .map_or(s.len(), |g| from + e + g + 1)
        });
    }
    let mut depth = 1;
    let mut i = from;
    while let Some(off) = lower[i..].find('<') {
        let at = i + off;
        if lower[at..].starts_with("<!--") {
            i = lower[at..].find("-->").map_or(s.len(), |e| at + e + 3);
            continue;
        }
        match tag(s, at) {
            Some(t) if t.name == name => {
                if t.close {
                    depth -= 1;
                    if depth == 0 {
                        return t.end;
                    }
                } else if !t.self_closing && !VOID.contains(&name) {
                    depth += 1;
                }
                i = t.end;
            }
            Some(t) if RAW.contains(&t.name.as_str()) && !t.close => {
                i = subtree_end(s, lower, &t.name, t.end);
            }
            Some(t) => i = t.end,
            None => i = at + 1,
        }
    }
    s.len()
}

struct Builder {
    blocks: Vec<Block>,
    cur: String,
    stack: Vec<String>,
    truncated: bool,
}

impl Builder {
    fn kind(&self) -> String {
        self.stack
            .iter()
            .rev()
            .find(|t| !matches!(t.as_str(), "body" | "html"))
            .cloned()
            .unwrap_or_else(|| "text".to_owned())
    }
    fn pre(&self) -> bool {
        self.stack.iter().any(|t| t == "pre")
    }
    fn flush(&mut self) {
        let text = sanitize(&self.cur);
        let text = if self.pre() {
            text.trim_matches('\n').trim_end().to_owned()
        } else {
            text.trim().to_owned()
        };
        self.cur.clear();
        if text.is_empty() {
            return;
        }
        if self.blocks.len() == BLOCKS_MAX {
            self.truncated = true;
            return;
        }
        let n = text.chars().count();
        let (text, cut) = if n > BLOCK_CHARS {
            (text.chars().take(BLOCK_CHARS).collect(), true)
        } else {
            (text, false)
        };
        let tag = self.kind();
        self.blocks.push(Block {
            tag,
            text,
            truncated: cut,
        });
    }
    fn push_text(&mut self, t: &str) {
        if self.pre() {
            self.cur.push_str(t);
            return;
        }
        for c in t.chars() {
            if c.is_whitespace() {
                if !self.cur.ends_with([' ', '\n', '\t']) && !self.cur.is_empty() {
                    self.cur.push(' ');
                }
            } else {
                self.cur.push(c);
            }
        }
    }
}

fn note(removed: &mut Vec<&'static str>, r: &'static str) {
    if !removed.contains(&r) {
        removed.push(r);
    }
}

pub(in crate::resources) fn extract(html: &str) -> Extract {
    let lower = html.to_ascii_lowercase();
    let mut b = Builder {
        blocks: Vec::new(),
        cur: String::new(),
        stack: Vec::new(),
        truncated: false,
    };
    let mut removed: Vec<&'static str> = Vec::new();
    let mut i = 0;
    let bytes = html.as_bytes();
    let mut text_start = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        // Text before this `<`.
        let text = &html[text_start..i];
        let start = i;
        if lower[i..].starts_with("<!--") {
            push_decoded(&mut b, text);
            note(&mut removed, "comments_removed");
            i = lower[i..].find("-->").map_or(bytes.len(), |e| i + e + 3);
            text_start = i;
            continue;
        }
        if lower[i..].starts_with("<!") || lower[i..].starts_with("<?") {
            push_decoded(&mut b, text);
            i = lower[i..].find('>').map_or(bytes.len(), |e| i + e + 1);
            text_start = i;
            continue;
        }
        let Some(t) = tag(html, start) else {
            i += 1;
            continue;
        };
        push_decoded(&mut b, text);
        i = t.end;
        text_start = i;
        if t.attrs.iter().any(|(k, _)| k.starts_with("on")) {
            note(&mut removed, "event_handlers_removed");
        }
        if t.close {
            if BLOCK_TAGS.contains(&t.name.as_str()) {
                b.flush();
                if let Some(at) = b.stack.iter().rposition(|x| *x == t.name) {
                    b.stack.truncate(at);
                }
            } else if matches!(t.name.as_str(), "td" | "th") {
                b.cur.push('\t');
            }
            continue;
        }
        let skip = removal(&t.name).or_else(|| hidden(&t.attrs).then_some("hidden_removed"));
        if let Some(r) = skip {
            note(&mut removed, r);
            if !t.self_closing && !VOID.contains(&t.name.as_str()) {
                i = subtree_end(html, &lower, &t.name, t.end);
                text_start = i;
            }
            continue;
        }
        if t.name == "a" && t.attrs.iter().any(|(k, _)| k == "href") {
            note(&mut removed, "links_inert");
        }
        match t.name.as_str() {
            "br" => {
                if b.pre() {
                    b.cur.push('\n');
                } else {
                    let trimmed = b.cur.trim_end_matches(' ').len();
                    b.cur.truncate(trimmed);
                    b.cur.push('\n');
                }
            }
            "td" | "th" => {
                if !b.cur.is_empty() && !b.cur.ends_with('\t') {
                    b.cur.push('\t');
                }
            }
            n if BLOCK_TAGS.contains(&n) => {
                b.flush();
                if n != "hr" && !VOID.contains(&n) && !t.self_closing {
                    b.stack.push(n.to_owned());
                }
            }
            _ => {}
        }
    }
    push_decoded(&mut b, &html[text_start.min(html.len())..]);
    b.flush();
    // Table rows: cells joined by tabs, without a trailing one.
    for blk in &mut b.blocks {
        if blk.text.contains('\t') {
            blk.text = blk
                .text
                .split('\t')
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .collect::<Vec<_>>()
                .join("\t");
        }
    }
    Extract {
        blocks: b.blocks,
        truncated: b.truncated,
        removed,
    }
}

fn push_decoded(b: &mut Builder, text: &str) {
    if text.is_empty() {
        return;
    }
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if text.as_bytes()[i] == b'&'
            && let Some(len) = text[i..].find(';').filter(|n| *n <= 10)
            && let Some(c) = entity(&text[i + 1..i + len])
        {
            out.push(c);
            i += len + 1;
            continue;
        }
        let c = text[i..].chars().next().expect("char boundary");
        out.push(c);
        i += c.len_utf8();
    }
    b.push_text(&out);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(html: &str) -> Vec<(String, String)> {
        extract(html)
            .blocks
            .into_iter()
            .map(|b| (b.tag, b.text))
            .collect()
    }

    #[test]
    fn visible_blocks_in_order() {
        let x = extract(
            "<!doctype html><html><head><title>Secret title</title><style>p{}</style></head>\
             <body><h1>Q3 &amp; totals</h1><p>Revenue   rose\n by <b>12%</b>.</p>\
             <ul><li>North</li><li>South<br>East</li></ul>\
             <table><tr><th>Region</th><th>Total</th></tr><tr><td>North</td><td>1,200</td></tr></table>\
             <pre>  a\n    b</pre></body></html>",
        );
        let t: Vec<(String, String)> = x
            .blocks
            .iter()
            .map(|b| (b.tag.clone(), b.text.clone()))
            .collect();
        assert_eq!(
            t,
            vec![
                ("h1".into(), "Q3 & totals".into()),
                ("p".into(), "Revenue rose by 12%.".into()),
                ("li".into(), "North".into()),
                ("li".into(), "South\nEast".into()),
                ("tr".into(), "Region\tTotal".into()),
                ("tr".into(), "North\t1,200".into()),
                ("pre".into(), "  a\n    b".into()),
            ]
        );
        assert!(x.removed.contains(&"hidden_removed"));
        assert!(!format!("{t:?}").contains("Secret"));
    }

    #[test]
    fn forms_values_scripts_and_hidden_content_never_appear() {
        let html = "<p>Before</p>\
            <form action=\"https://evil.test\"><label>Card</label><input name=card value=\"4111-1111\">\
            <textarea>private notes</textarea><select><option selected>secret-choice</option></select>\
            <button onclick=\"steal()\">Send</button></form>\
            <input type=hidden value=\"csrf-token\">\
            <script>document.cookie</script><noscript>no js</noscript>\
            <div hidden>hidden-attr</div><p aria-hidden=\"true\">aria-hidden</p>\
            <span style=\"display: none\">css-hidden</span><div style=\"visibility:hidden\">vis-hidden</div>\
            <iframe src=\"https://evil.test\">frame text</iframe><svg><text>svg text</text></svg>\
            <img src=x onerror=alert(1) alt=\"alt text\"><!-- comment secret -->\
            <p onmouseover=\"x()\">After <a href=\"javascript:alert(1)\">link text</a></p>";
        let x = extract(html);
        let all: String = x
            .blocks
            .iter()
            .map(|b| b.text.as_str())
            .collect::<Vec<_>>()
            .join("|");
        assert_eq!(all, "Before|After link text");
        for gone in [
            "4111",
            "private",
            "secret",
            "csrf",
            "cookie",
            "no js",
            "hidden",
            "frame text",
            "svg text",
            "alt text",
            "javascript",
            "evil",
            "steal",
            "Card",
            "Send",
        ] {
            assert!(!all.contains(gone), "{gone}");
        }
        for r in [
            "forms_removed",
            "scripts_removed",
            "hidden_removed",
            "media_removed",
            "comments_removed",
            "event_handlers_removed",
            "links_inert",
        ] {
            assert!(x.removed.contains(&r), "{r}: {:?}", x.removed);
        }
    }

    #[test]
    fn nested_hidden_subtrees_and_unclosed_elements_are_dropped_whole() {
        assert_eq!(
            texts("<div hidden><div>inner</div><p>more</p></div><p>shown</p>"),
            vec![("p".into(), "shown".into())]
        );
        // An unclosed hidden element swallows the rest rather than leaking it.
        assert_eq!(
            texts("<p>ok</p><div hidden><p>leak"),
            vec![("p".into(), "ok".into())]
        );
        assert_eq!(texts("<p>ok<script>x"), vec![("p".into(), "ok".into())]);
        assert_eq!(
            texts("a < b and c"),
            vec![("text".into(), "a < b and c".into())]
        );
    }

    #[test]
    fn controls_and_overrides_are_removed() {
        assert_eq!(
            texts("<p>pay \u{202E}1234\u{202C} now\u{0007}</p>"),
            vec![("p".into(), "pay 1234 now".into())]
        );
    }

    #[test]
    fn blocks_and_their_text_are_bounded() {
        let many = "<p>x</p>".repeat(BLOCKS_MAX + 5);
        let x = extract(&many);
        assert_eq!(x.blocks.len(), BLOCKS_MAX);
        assert!(x.truncated);
        let long = format!("<p>{}</p>", "y".repeat(BLOCK_CHARS + 10));
        let x = extract(&long);
        assert_eq!(x.blocks[0].text.chars().count(), BLOCK_CHARS);
        assert!(x.blocks[0].truncated);
    }
}
