//! The Mermaid viewer (`mermaid-v1`): the flowchart and sequence-diagram subset, laid out here.
//!
//! Qualified: `graph`/`flowchart` with a direction, nodes with rectangle, rounded, stadium,
//! circle and diamond shapes, solid/dotted/thick links with or without arrow heads and labels,
//! link chains; and `sequenceDiagram` with participants/actors, the message arrows and notes.
//! Labels are plain text: `<br>` becomes a line break and any other markup is removed. Styles,
//! classes and subgraph frames are ignored (reported); `click`/`href`/`callback` are removed, so a
//! diagram never links or runs anything. Every other diagram type falls back to its source as
//! `diagram_type_not_qualified`. Layout is a bounded layered layout computed in process.
mod layout;

use super::{Rendered, clip, fallback, text_width};
use serde_json::{Value, json};

pub(in crate::resources) const BUILD: &str = "aicos-viewer-mermaid@2026.12.1";
pub(in crate::resources) const PROFILE: &str = "mermaid-v1";

const CHARS_MAX: usize = 20_000;
const NODES_MAX: usize = 100;
const EDGES_MAX: usize = 200;
const LABEL_MAX: usize = 120;
const PARTICIPANTS_MAX: usize = 30;
const MESSAGES_MAX: usize = 200;

pub(super) fn bounds() -> Value {
    json!({"diagramChars":CHARS_MAX,"nodes":NODES_MAX,"edges":EDGES_MAX,"labelChars":LABEL_MAX,
        "participants":PARTICIPANTS_MAX,"messages":MESSAGES_MAX})
}

struct Fail(&'static str, Option<String>);

/// Collected losses while parsing.
#[derive(Default)]
struct Lost(Vec<&'static str>);
impl Lost {
    fn add(&mut self, l: &'static str) {
        if !self.0.contains(&l) {
            self.0.push(l);
        }
    }
}

/// A label as plain text: `<br>` is a line break, other tags are removed, length is bounded.
fn label(raw: &str, lost: &mut Lost) -> String {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix('"')
        .and_then(|r| r.strip_suffix('"'))
        .unwrap_or(raw);
    let mut out = String::new();
    let mut rest = raw;
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        match tail.find('>') {
            Some(end) => {
                let tag = tail[1..end].trim().trim_end_matches('/').trim();
                if tag.eq_ignore_ascii_case("br") {
                    out.push('\n');
                } else {
                    lost.add("markup_removed");
                }
                rest = &tail[end + 1..];
            }
            None => {
                out.push_str(tail);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    let out = out.replace("#quot;", "\"").trim().to_owned();
    let (s, cut) = clip(&out, LABEL_MAX);
    if cut {
        lost.add("labels_truncated");
    }
    s
}

/// Statements: lines split on `;`, comments (`%%`) removed, blank lines dropped, with line numbers.
fn statements(src: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    for (i, line) in src.lines().enumerate() {
        let line = match line.find("%%") {
            Some(at) => &line[..at],
            None => line,
        };
        for part in line.split(';') {
            let t = part.trim();
            if !t.is_empty() {
                out.push((i + 1, t.to_owned()));
            }
        }
    }
    out
}

pub(super) fn render(source: &str) -> Rendered {
    if source.chars().count() > CHARS_MAX {
        return fallback("exceeds_limits", Some("characters".to_owned()));
    }
    let stmts = statements(source);
    let Some((_, head)) = stmts.first() else {
        return fallback("invalid_syntax", Some("empty diagram".to_owned()));
    };
    let first = head.split_whitespace().next().unwrap_or("");
    let result = match first {
        "graph" | "flowchart" => flowchart(head, &stmts[1..]),
        "sequenceDiagram" => sequence(&stmts[1..]),
        other => Err(Fail("diagram_type_not_qualified", Some(clip(other, 40).0))),
    };
    match result {
        Ok((model, alt, lost)) => Rendered::Model {
            model,
            alt,
            fidelity: lost.0,
        },
        Err(Fail(reason, detail)) => fallback(reason, detail),
    }
}

// ------------------------------------------------------------------------------- flowchart

#[cfg_attr(test, derive(Debug))]
pub(super) struct Node {
    pub id: String,
    pub label: String,
    pub shape: &'static str,
    labelled: bool,
}

#[cfg_attr(test, derive(Debug))]
pub(super) struct Edge {
    pub from: usize,
    pub to: usize,
    pub label: Option<String>,
    pub style: &'static str,
    pub arrow: bool,
}

struct Chart {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
}

impl Chart {
    fn node(&mut self, id: &str, shaped: Option<(String, &'static str)>) -> Result<usize, Fail> {
        let at = match self.nodes.iter().position(|n| n.id == id) {
            Some(at) => at,
            None => {
                if self.nodes.len() == NODES_MAX {
                    return Err(Fail("exceeds_limits", Some("nodes".into())));
                }
                self.nodes.push(Node {
                    id: id.to_owned(),
                    label: id.to_owned(),
                    shape: "rect",
                    labelled: false,
                });
                self.nodes.len() - 1
            }
        };
        if let Some((l, shape)) = shaped
            && !self.nodes[at].labelled
        {
            self.nodes[at].label = l;
            self.nodes[at].shape = shape;
            self.nodes[at].labelled = true;
        }
        Ok(at)
    }
}

fn is_id(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// A node reference at `s[*i..]`: its ID and, when given, label and shape.
#[allow(clippy::type_complexity)]
fn node_ref(
    s: &[char],
    i: &mut usize,
    lost: &mut Lost,
) -> Result<Option<(String, Option<(String, &'static str)>)>, Fail> {
    while *i < s.len() && s[*i].is_whitespace() {
        *i += 1;
    }
    let start = *i;
    while *i < s.len() && is_id(s[*i]) {
        *i += 1;
    }
    if *i == start {
        return Ok(None);
    }
    let id: String = s[start..*i].iter().collect();
    let rest: String = s[*i..].iter().collect();
    const SHAPES: &[(&str, &str, &str)] = &[
        ("((", "))", "circle"),
        ("([", "])", "stadium"),
        ("[[", "]]", "rect"),
        ("[(", ")]", "rect"),
        ("{{", "}}", "rect"),
        ("[", "]", "rect"),
        ("(", ")", "round"),
        ("{", "}", "diamond"),
        (">", "]", "rect"),
    ];
    for (open, close, shape) in SHAPES {
        if let Some(body) = rest.strip_prefix(open) {
            // A quoted label may hold the closing characters.
            let end = if let Some(quoted) = body.strip_prefix('"') {
                quoted
                    .find('"')
                    .and_then(|q| body[q + 2..].find(close).map(|c| q + 2 + c))
            } else {
                body.find(close)
            };
            let Some(end) = end else {
                return Err(Fail("invalid_syntax", Some(format!("unclosed {open}"))));
            };
            *i += open.chars().count() + body[..end].chars().count() + close.chars().count();
            return Ok(Some((id, Some((label(&body[..end], lost), shape)))));
        }
    }
    Ok(Some((id, None)))
}

/// A link at `s[*i..]`: style, arrow head and label.
#[allow(clippy::type_complexity)]
fn link(
    s: &[char],
    i: &mut usize,
    lost: &mut Lost,
) -> Result<Option<(&'static str, bool, Option<String>)>, Fail> {
    while *i < s.len() && s[*i].is_whitespace() {
        *i += 1;
    }
    let start = *i;
    if *i < s.len() && s[*i] == '<' {
        *i += 1;
    }
    let run = *i;
    while *i < s.len() && matches!(s[*i], '-' | '=' | '.') {
        *i += 1;
    }
    let body: String = s[run..*i].iter().collect();
    if body.len() < 2 && !(body == "-" && s.get(*i) == Some(&'.')) {
        *i = start;
        return Ok(None);
    }
    let style = |b: &str| {
        if b.contains('.') {
            "dotted"
        } else if b.contains('=') {
            "thick"
        } else {
            "solid"
        }
    };
    let mut head = false;
    if *i < s.len() && matches!(s[*i], '>' | 'x' | 'o') {
        head = s[*i] == '>';
        *i += 1;
    }
    let mut text: Option<String> = None;
    if !head && matches!(body.as_str(), "--" | "==" | "-.") && s.get(*i) == Some(&' ') {
        // `A -- label --> B`: the label runs to the closing part of the link.
        let rest: String = s[*i..].iter().collect();
        let closers = ["-->", "---", "==>", "===", ".->", ".-"];
        let found = closers
            .iter()
            .filter_map(|c| rest.find(c).map(|at| (at, *c)))
            .min_by_key(|(at, c)| (*at, usize::MAX - c.len()));
        let Some((at, closer)) = found else {
            return Err(Fail(
                "invalid_syntax",
                Some("unterminated link label".into()),
            ));
        };
        text = Some(label(&rest[..at], lost));
        *i += rest[..at].chars().count() + closer.chars().count();
        while *i < s.len() && matches!(s[*i], '-' | '=' | '.') {
            *i += 1;
        }
        head = closer.ends_with('>');
        if !head && *i < s.len() && s[*i] == '>' {
            head = true;
            *i += 1;
        }
    }
    while *i < s.len() && s[*i] == ' ' {
        *i += 1;
    }
    if *i < s.len() && s[*i] == '|' {
        let rest: String = s[*i + 1..].iter().collect();
        let Some(end) = rest.find('|') else {
            return Err(Fail("invalid_syntax", Some("unclosed |label|".into())));
        };
        text = Some(label(&rest[..end], lost));
        *i += 1 + rest[..end].chars().count() + 1;
    }
    Ok(Some((style(&body), head, text)))
}

fn flowchart(head: &str, stmts: &[(usize, String)]) -> Result<(Value, String, Lost), Fail> {
    let direction = match head.split_whitespace().nth(1).unwrap_or("TD") {
        "TD" | "TB" => "TD",
        "BT" => "BT",
        "LR" => "LR",
        "RL" => "RL",
        other => return Err(Fail("invalid_syntax", Some(format!("direction {other}")))),
    };
    let mut lost = Lost::default();
    let mut chart = Chart {
        nodes: Vec::new(),
        edges: Vec::new(),
    };
    for (line, st) in stmts {
        let word = st.split_whitespace().next().unwrap_or("");
        match word {
            "classDef" | "class" | "style" | "linkStyle" => {
                lost.add("styles_ignored");
                continue;
            }
            "click" | "callback" | "href" => {
                lost.add("interactions_removed");
                continue;
            }
            "subgraph" | "end" | "direction" => {
                lost.add("subgraphs_flattened");
                continue;
            }
            _ => {}
        }
        if st.contains('&') {
            return Err(Fail("unsupported_syntax", Some(format!("line {line}: &"))));
        }
        let s: Vec<char> = st.chars().collect();
        let mut i = 0;
        let Some((id, shaped)) = node_ref(&s, &mut i, &mut lost)? else {
            return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
        };
        let mut prev = chart.node(&id, shaped)?;
        while let Some((style, arrow, text)) = link(&s, &mut i, &mut lost)? {
            let Some((id, shaped)) = node_ref(&s, &mut i, &mut lost)? else {
                return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
            };
            let next = chart.node(&id, shaped)?;
            if chart.edges.len() == EDGES_MAX {
                return Err(Fail("exceeds_limits", Some("edges".into())));
            }
            chart.edges.push(Edge {
                from: prev,
                to: next,
                label: text,
                style,
                arrow,
            });
            prev = next;
        }
        while i < s.len() && s[i].is_whitespace() {
            i += 1;
        }
        if i < s.len() {
            if s[i..].iter().collect::<String>().starts_with(":::") {
                lost.add("styles_ignored");
            } else {
                return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
            }
        }
    }
    if chart.nodes.is_empty() {
        return Err(Fail("invalid_syntax", Some("no nodes".into())));
    }
    let model = layout::flowchart(direction, &chart.nodes, &chart.edges);
    let mut alt = format!(
        "Flowchart ({}) with {} nodes and {} links.",
        match direction {
            "LR" => "left to right",
            "RL" => "right to left",
            "BT" => "bottom to top",
            _ => "top to bottom",
        },
        chart.nodes.len(),
        chart.edges.len()
    );
    for e in &chart.edges {
        let (a, b) = (&chart.nodes[e.from].label, &chart.nodes[e.to].label);
        alt.push_str(&match &e.label {
            Some(l) => format!(" {a} leads to {b} ({l})."),
            None => format!(" {a} leads to {b}."),
        });
    }
    Ok((model, clip(&alt.replace('\n', " "), 2_000).0, lost))
}

// -------------------------------------------------------------------------------- sequence

#[cfg_attr(test, derive(Debug))]
pub(super) struct Message {
    pub from: usize,
    pub to: usize,
    pub text: String,
    pub style: &'static str,
    pub head: &'static str,
}

#[cfg_attr(test, derive(Debug))]
pub(super) enum Step {
    Message(Message),
    Note {
        from: usize,
        to: usize,
        place: &'static str,
        text: String,
    },
}

const ARROWS: &[(&str, &str, &str)] = &[
    ("-->>", "dotted", "filled"),
    ("->>", "solid", "filled"),
    ("--x", "dotted", "cross"),
    ("-x", "solid", "cross"),
    ("--)", "dotted", "open"),
    ("-)", "solid", "open"),
    ("-->", "dotted", "none"),
    ("->", "solid", "none"),
];

fn participant(
    names: &mut Vec<(String, String)>,
    id: &str,
    label_: Option<String>,
) -> Result<usize, Fail> {
    if id.is_empty() || !id.chars().all(|c| is_id(c) || c == '-' || c == '.') {
        return Err(Fail(
            "invalid_syntax",
            Some(format!("participant {}", clip(id, 40).0)),
        ));
    }
    if let Some(at) = names.iter().position(|(n, _)| n == id) {
        if let Some(l) = label_ {
            names[at].1 = l;
        }
        return Ok(at);
    }
    if names.len() == PARTICIPANTS_MAX {
        return Err(Fail("exceeds_limits", Some("participants".into())));
    }
    names.push((id.to_owned(), label_.unwrap_or_else(|| id.to_owned())));
    Ok(names.len() - 1)
}

fn sequence(stmts: &[(usize, String)]) -> Result<(Value, String, Lost), Fail> {
    let mut lost = Lost::default();
    let mut names: Vec<(String, String)> = Vec::new();
    let mut steps: Vec<Step> = Vec::new();
    for (line, st) in stmts {
        let word = st.split_whitespace().next().unwrap_or("");
        match word {
            "participant" | "actor" => {
                let rest = st[word.len()..].trim();
                let (id, l) = match rest.split_once(" as ") {
                    Some((id, l)) => (id.trim(), Some(label(l, &mut lost))),
                    None => (rest, None),
                };
                participant(&mut names, id, l)?;
                continue;
            }
            "autonumber" | "activate" | "deactivate" => {
                lost.add("activations_ignored");
                continue;
            }
            "loop" | "alt" | "else" | "opt" | "par" | "and" | "critical" | "break" | "rect"
            | "end" | "option" => {
                lost.add("frames_flattened");
                continue;
            }
            "title" | "box" | "link" | "links" | "create" | "destroy" => {
                lost.add("interactions_removed");
                continue;
            }
            _ => {}
        }
        if steps.len() == MESSAGES_MAX {
            return Err(Fail("exceeds_limits", Some("messages".into())));
        }
        if word.eq_ignore_ascii_case("note") {
            let Some((place_part, text)) = st.split_once(':') else {
                return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
            };
            let rest = place_part[4..].trim();
            let (place, who) = if let Some(w) = rest.strip_prefix("left of") {
                ("left", w)
            } else if let Some(w) = rest.strip_prefix("right of") {
                ("right", w)
            } else if let Some(w) = rest.strip_prefix("over") {
                ("over", w)
            } else {
                return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
            };
            let mut ids = who.split(',').map(str::trim);
            let a = participant(&mut names, ids.next().unwrap_or(""), None)?;
            let b = match ids.next() {
                Some(id) => participant(&mut names, id, None)?,
                None => a,
            };
            steps.push(Step::Note {
                from: a.min(b),
                to: a.max(b),
                place,
                text: label(text, &mut lost),
            });
            continue;
        }
        let (lhs, text) = match st.split_once(':') {
            Some((l, t)) => (l, t),
            None => (st.as_str(), ""),
        };
        let found = (0..lhs.len())
            .filter(|i| lhs.is_char_boundary(*i))
            .find_map(|i| {
                ARROWS
                    .iter()
                    .find(|(a, _, _)| lhs[i..].starts_with(a))
                    .map(|a| (i, a))
            });
        let Some((at, (arrow, style, head))) = found else {
            return Err(Fail("invalid_syntax", Some(format!("line {line}"))));
        };
        let from = lhs[..at].trim();
        let raw_to = lhs[at + arrow.len()..].trim();
        if raw_to.starts_with(['+', '-']) {
            lost.add("activations_ignored");
        }
        let to = raw_to.trim_start_matches(['+', '-']).trim();
        let from = participant(&mut names, from, None)?;
        let to = participant(&mut names, to, None)?;
        steps.push(Step::Message(Message {
            from,
            to,
            text: label(text, &mut lost),
            style,
            head,
        }));
    }
    if names.is_empty() {
        return Err(Fail("invalid_syntax", Some("no participants".into())));
    }
    let model = layout::sequence(&names, &steps);
    let mut alt = format!(
        "Sequence diagram with {} participants ({}).",
        names.len(),
        names
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    );
    for s in &steps {
        match s {
            Step::Message(m) => alt.push_str(&format!(
                " {} to {}: {}.",
                names[m.from].1, names[m.to].1, m.text
            )),
            Step::Note { from, text, .. } => {
                alt.push_str(&format!(" Note at {}: {}.", names[*from].1, text))
            }
        }
    }
    Ok((model, clip(&alt.replace('\n', " "), 2_000).0, lost))
}

/// Width of a label box (at least `min`).
pub(super) fn box_width(label: &str, min: u32) -> u32 {
    (text_width(label) + 24).max(min)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(src: &str) -> (Value, Vec<&'static str>, String) {
        match render(src) {
            Rendered::Model {
                model,
                fidelity,
                alt,
            } => (model, fidelity, alt),
            Rendered::Fallback { reason, detail } => panic!("{src}: {reason} {detail:?}"),
        }
    }
    fn refused(src: &str) -> &'static str {
        match render(src) {
            Rendered::Fallback { reason, .. } => reason,
            Rendered::Model { .. } => panic!("{src} rendered"),
        }
    }

    #[test]
    fn flowchart_nodes_links_and_labels() {
        let (m, lost, alt) = model(
            "graph TD\n  A[Start] --> B{Is it?}\n  B -->|Yes| C(Done)\n  B -- No --> D((Retry))\n  D -.-> A\n  C ==> E([End]) %% comment\n",
        );
        assert_eq!(m["kind"], "flowchart");
        assert_eq!(m["direction"], "TD");
        let nodes = m["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 5);
        let shape = |id: &str| {
            nodes.iter().find(|n| n["id"] == id).unwrap()["shape"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        assert_eq!(shape("B"), "diamond");
        assert_eq!(shape("C"), "round");
        assert_eq!(shape("D"), "circle");
        assert_eq!(shape("E"), "stadium");
        let edges = m["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 5);
        assert_eq!(edges[1]["label"], "Yes");
        assert_eq!(edges[2]["label"], "No");
        assert_eq!(edges[3]["style"], "dotted");
        assert_eq!(edges[4]["style"], "thick");
        assert!(edges.iter().all(|e| e["arrow"] == true));
        assert!(lost.is_empty());
        assert!(alt.contains("Start leads to Is it?"));
        // Every node lies inside the canvas.
        let (w, h) = (m["width"].as_u64().unwrap(), m["height"].as_u64().unwrap());
        for n in nodes {
            assert!(n["x"].as_u64().unwrap() + n["w"].as_u64().unwrap() <= w);
            assert!(n["y"].as_u64().unwrap() + n["h"].as_u64().unwrap() <= h);
        }
    }

    #[test]
    fn layered_layout_puts_successors_below_or_right() {
        let (m, ..) = model("graph TD\nA-->B\nB-->C\nA-->C\n");
        let y = |id: &str| {
            m["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|n| n["id"] == id)
                .unwrap()["y"]
                .as_u64()
                .unwrap()
        };
        assert!(y("A") < y("B") && y("B") < y("C"));
        let (m, ..) = model("flowchart LR\nA-->B\n");
        let n = m["nodes"].as_array().unwrap();
        assert!(n[0]["x"].as_u64() < n[1]["x"].as_u64());
        // A cycle still lays out (the back link is drawn, not followed).
        let (m, ..) = model("graph TD\nA-->B\nB-->A\n");
        assert_eq!(m["edges"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn labels_are_text_and_interactions_are_removed() {
        let (m, lost, _) = model(
            "graph TD\nA[\"<b>Bold</b><br/>line <img src=x onerror=alert(1)>\"] --> B\nclick A \"https://evil.test\"\nclick B callback\nstyle A fill:#f00\n",
        );
        let a = &m["nodes"][0];
        assert_eq!(a["label"], "Bold\nline");
        assert!(!m.to_string().contains("evil"));
        assert!(!m.to_string().contains("onerror"));
        assert_eq!(
            lost,
            vec!["markup_removed", "interactions_removed", "styles_ignored"]
        );
    }

    #[test]
    fn sequence_messages_and_notes() {
        let (m, lost, alt) = model(
            "sequenceDiagram\n participant A as Alice\n actor B as Bob\n A->>B: Hello\n B-->>A: Hi\n A-x B: Lost\n Note over A,B: Both\n loop Every day\n A->B: ping\n end\n",
        );
        assert_eq!(m["kind"], "sequence");
        assert_eq!(m["participants"].as_array().unwrap().len(), 2);
        assert_eq!(m["participants"][0]["label"], "Alice");
        let msgs = m["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0]["head"], "filled");
        assert_eq!(msgs[1]["style"], "dotted");
        assert_eq!(msgs[2]["head"], "cross");
        assert_eq!(m["notes"].as_array().unwrap().len(), 1);
        assert_eq!(lost, vec!["frames_flattened"]);
        assert!(alt.contains("Alice to Bob: Hello"));
    }

    #[test]
    fn unqualified_invalid_and_oversized_diagrams_fall_back() {
        assert_eq!(
            refused("pie title Pets\n\"Dogs\": 3\n"),
            "diagram_type_not_qualified"
        );
        assert_eq!(
            refused("classDiagram\nA <|-- B\n"),
            "diagram_type_not_qualified"
        );
        assert_eq!(refused("graph XY\nA-->B"), "invalid_syntax");
        assert_eq!(refused("graph TD\nA[open --> B"), "invalid_syntax");
        assert_eq!(refused("graph TD\nA & B --> C"), "unsupported_syntax");
        assert_eq!(refused(""), "invalid_syntax");
        let many: String = (0..NODES_MAX + 1).map(|i| format!("n{i}\n")).collect();
        assert_eq!(refused(&format!("graph TD\n{many}")), "exceeds_limits");
        let edges = "A-->B\n".repeat(EDGES_MAX + 1);
        assert_eq!(refused(&format!("graph TD\n{edges}")), "exceeds_limits");
        let huge = "%%".repeat(CHARS_MAX);
        assert_eq!(refused(&huge), "exceeds_limits");
        let msgs = "A->>B: x\n".repeat(MESSAGES_MAX + 1);
        assert_eq!(
            refused(&format!("sequenceDiagram\n{msgs}")),
            "exceeds_limits"
        );
    }

    #[test]
    fn long_labels_are_cut() {
        let long = "x".repeat(LABEL_MAX + 10);
        let (m, lost, _) = model(&format!("graph TD\nA[{long}]"));
        assert_eq!(
            m["nodes"][0]["label"].as_str().unwrap().chars().count(),
            LABEL_MAX
        );
        assert_eq!(lost, vec!["labels_truncated"]);
    }
}
