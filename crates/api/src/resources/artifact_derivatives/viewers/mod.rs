//! Cowork 22e (ADR-0233 addendum): qualified viewer profiles for math, Mermaid and WaveDrom.
//!
//! A viewer reads one exact source revision (resolved and reauthorized through the criterion
//! selection like every derivative) and turns each diagram or formula it finds into a bounded,
//! inert **model**: a whitelisted MathML tree, positioned diagram boxes and lines, or timing lanes.
//! The model is data; the browser draws it with its own elements and escaped text. Nothing in a
//! source is ever handed to a markup parser, a script engine or a network client, here or in the
//! browser. Every parser is linear in its input and capped (characters, nesting, nodes, edges,
//! lanes, cycles); a block that exceeds a bound or uses syntax outside the qualified subset
//! degrades to its source with a stable reason, and the rest of the file still renders.
//!
//! Each viewer is its own renderer build and profile, so derivatives are deduplicated by source
//! revision and build, a retired build stops rendering and serving, and unused derivatives are
//! disposed after 30 days, exactly as for the inert profile.
pub(super) mod math;
pub(super) mod mermaid;
pub(super) mod wavedrom;

use super::inert::{Derivation, Page, extension, sniff};
use super::*;

/// Whole-source bound: larger sources are refused before any parsing.
pub(super) const SOURCE_MAX: usize = 262_144;
/// Blocks rendered from one source; further blocks are cut and the derivative says so.
pub(super) const BLOCKS_MAX: usize = 20;

pub(super) const MATH: Profile = Profile {
    build: math::BUILD,
    profile: math::PROFILE,
    derive: |m, p, b| derive(Viewer::Math, m, p, b),
};
pub(super) const MERMAID: Profile = Profile {
    build: mermaid::BUILD,
    profile: mermaid::PROFILE,
    derive: |m, p, b| derive(Viewer::Mermaid, m, p, b),
};
pub(super) const WAVEDROM: Profile = Profile {
    build: wavedrom::BUILD,
    profile: wavedrom::PROFILE,
    derive: |m, p, b| derive(Viewer::Wavedrom, m, p, b),
};

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub(super) enum Viewer {
    Math,
    Mermaid,
    Wavedrom,
}

impl Viewer {
    fn name(self) -> &'static str {
        match self {
            Viewer::Math => "math",
            Viewer::Mermaid => "mermaid",
            Viewer::Wavedrom => "wavedrom",
        }
    }
    /// Extensions whose whole file is one block of this viewer.
    fn whole(self, ext: &str) -> bool {
        match self {
            Viewer::Math => ext == "math",
            Viewer::Mermaid => matches!(ext, "mmd" | "mermaid"),
            Viewer::Wavedrom => matches!(ext, "wavedrom" | "wavejson"),
        }
    }
    fn bounds(self) -> Value {
        let mut b = json!({"sourceBytes":SOURCE_MAX,"blocks":BLOCKS_MAX});
        let extra = match self {
            Viewer::Math => math::bounds(),
            Viewer::Mermaid => mermaid::bounds(),
            Viewer::Wavedrom => wavedrom::bounds(),
        };
        if let (Some(b), Value::Object(e)) = (b.as_object_mut(), extra) {
            b.extend(e);
        }
        b
    }
}

/// The viewer profile named in a path segment.
pub(super) fn profile(name: &str) -> Result<(&'static Profile, Option<Viewer>), Problem> {
    match name {
        math::PROFILE => Ok((&MATH, Some(Viewer::Math))),
        mermaid::PROFILE => Ok((&MERMAID, Some(Viewer::Mermaid))),
        wavedrom::PROFILE => Ok((&WAVEDROM, Some(Viewer::Wavedrom))),
        super::html_excerpt::PROFILE => Ok((&super::html_excerpt::HTML_EXCERPT, None)),
        _ => Err(Problem::ValidationDetail(
            "No such viewer profile.".into(),
            json!([crate::tenants::issue(
                "profile",
                "Expected one of math-v1, mermaid-v1, wavedrom-v1, html-excerpt-v1."
            )]),
        )),
    }
}

/// One block's rendering: a model, or the reason it is shown as source.
#[cfg_attr(test, derive(Debug))]
pub(super) enum Rendered {
    Model {
        model: Value,
        alt: String,
        /// What the model leaves out (stable words, e.g. `interactions_removed`).
        fidelity: Vec<&'static str>,
    },
    Fallback {
        reason: &'static str,
        detail: Option<String>,
    },
}

pub(super) fn fallback(reason: &'static str, detail: impl Into<Option<String>>) -> Rendered {
    Rendered::Fallback {
        reason,
        detail: detail.into(),
    }
}

/// A block found in a source: where it starts (1-based line) and whether it is the whole file.
#[cfg_attr(test, derive(Debug))]
pub(super) struct Found {
    pub whole: bool,
    pub line: usize,
    pub text: String,
}

/// Fenced blocks (```` ```name ```` … ```` ``` ````) of Markdown whose info string is `names`.
fn fences(text: &str, names: &[&str]) -> Vec<Found> {
    let mut out = Vec::new();
    let mut open: Option<(usize, String, usize)> = None; // (line, fence, indent-free start)
    let mut buf = String::new();
    for (i, line) in text.lines().enumerate() {
        let t = line.trim_start();
        match &open {
            None => {
                let ticks = t.chars().take_while(|c| *c == '`' || *c == '~').count();
                if ticks >= 3 {
                    let fence: String = t.chars().take(ticks).collect();
                    let info = t[fence.len()..].trim().to_ascii_lowercase();
                    let lang = info.split_whitespace().next().unwrap_or("");
                    if names.contains(&lang) {
                        open = Some((i + 1, fence, 0));
                        buf.clear();
                    } else {
                        // Skip other fenced code: a diagram name inside it is not a block.
                        open = Some((i + 1, fence, usize::MAX));
                    }
                }
            }
            Some((start, fence, mode)) => {
                if t.starts_with(fence.as_str()) && t[fence.len()..].trim().is_empty() {
                    if *mode == 0 {
                        out.push(Found {
                            whole: false,
                            line: start + 1,
                            text: std::mem::take(&mut buf),
                        });
                    }
                    open = None;
                } else if *mode == 0 {
                    buf.push_str(line);
                    buf.push('\n');
                }
            }
        }
    }
    out
}

/// Display math of Markdown or TeX outside code: `$$…$$` and `\[…\]`.
fn display_math(text: &str) -> Vec<Found> {
    let mut out = Vec::new();
    let mut in_code: Option<String> = None;
    let mut cur: Option<(usize, &str, String)> = None;
    for (i, line) in text.lines().enumerate() {
        let t = line.trim();
        if cur.is_none() {
            let ticks = t.chars().take_while(|c| *c == '`' || *c == '~').count();
            if ticks >= 3 {
                let fence: String = t.chars().take(ticks).collect();
                match &in_code {
                    Some(f) if t.starts_with(f.as_str()) && t[f.len()..].trim().is_empty() => {
                        in_code = None
                    }
                    None => in_code = Some(fence),
                    _ => {}
                }
                continue;
            }
            if in_code.is_some() {
                continue;
            }
        }
        let mut rest = t;
        loop {
            match &mut cur {
                None => {
                    let open = [("$$", "$$"), ("\\[", "\\]")]
                        .iter()
                        .filter_map(|(o, c)| rest.find(o).map(|at| (at, *o, *c)))
                        .min_by_key(|(at, _, _)| *at);
                    let Some((at, o, c)) = open else { break };
                    rest = &rest[at + o.len()..];
                    cur = Some((i + 1, c, String::new()));
                }
                Some((start, close, buf)) => {
                    if let Some(at) = rest.find(*close) {
                        buf.push_str(&rest[..at]);
                        rest = &rest[at + close.len()..];
                        let body = std::mem::take(buf);
                        if !body.trim().is_empty() {
                            out.push(Found {
                                whole: false,
                                line: *start,
                                text: body.trim().to_owned(),
                            });
                        }
                        cur = None;
                    } else {
                        buf.push_str(rest);
                        buf.push('\n');
                        break;
                    }
                }
            }
        }
    }
    out
}

/// The blocks of `viewer` in a source named `path` (`None` when the source is not one it reads).
pub(super) fn blocks(viewer: Viewer, path: Option<&str>, text: &str) -> Option<Vec<Found>> {
    let ext = extension(path);
    let ext = ext.as_deref().unwrap_or("");
    if viewer.whole(ext) {
        return Some(vec![Found {
            whole: true,
            line: 1,
            text: text.to_owned(),
        }]);
    }
    match (viewer, ext) {
        (_, "md" | "markdown") => Some(match viewer {
            Viewer::Math => {
                let mut f = fences(text, &["math", "latex", "tex"]);
                f.extend(display_math(text));
                f.sort_by_key(|b| b.line);
                f
            }
            Viewer::Mermaid => fences(text, &["mermaid"]),
            Viewer::Wavedrom => fences(text, &["wavedrom"]),
        }),
        (Viewer::Math, "tex" | "latex") => Some(display_math(text)),
        (Viewer::Wavedrom, "json") => Some(vec![Found {
            whole: true,
            line: 1,
            text: text.to_owned(),
        }]),
        _ => None,
    }
}

fn render_block(viewer: Viewer, source: &str) -> Rendered {
    match viewer {
        Viewer::Math => math::render(source),
        Viewer::Mermaid => mermaid::render(source),
        Viewer::Wavedrom => wavedrom::render(source),
    }
}

fn refuse(outcome: &'static str, reason: &'static str, format: &'static str) -> Derivation {
    Derivation::Refused {
        outcome,
        reason,
        format: Some(format),
    }
}

/// Derive one JSON page per block found (at most [`BLOCKS_MAX`]).
pub(super) fn derive(viewer: Viewer, mime: &str, path: Option<&str>, bytes: &[u8]) -> Derivation {
    let name = viewer.name();
    if mime != "text/plain; charset=utf-8" {
        return refuse("unsupported", "not_viewer_source", name);
    }
    if sniff(bytes).is_some() {
        return refuse("corrupted", "type_mismatch", name);
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return refuse("corrupted", "invalid_encoding", name);
    };
    if text.contains('\0') {
        return refuse("corrupted", "invalid_encoding", name);
    }
    if bytes.len() > SOURCE_MAX {
        return refuse("unsupported", "exceeds_limits", name);
    }
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    let Some(mut found) = blocks(viewer, path, text) else {
        return refuse("unsupported", "not_viewer_source", name);
    };
    if found.is_empty() {
        return refuse("unsupported", "no_viewer_content", name);
    }
    let truncated = found.len() > BLOCKS_MAX;
    found.truncate(BLOCKS_MAX);
    let mut fidelity: Vec<&'static str> = Vec::new();
    let pages = found
        .into_iter()
        .enumerate()
        .map(|(i, f)| {
            let mut page = json!({"viewer":name,"block":i,
                "origin":{"kind":if f.whole {"file"} else {"block"},"line":f.line},
                "source":f.text,"state":"rendered","reason":null,"detail":null,
                "model":null,"alt":null,"fidelityLoss":[]});
            match render_block(viewer, &f.text) {
                Rendered::Model {
                    model,
                    alt,
                    fidelity: lost,
                } => {
                    for l in &lost {
                        if !fidelity.contains(l) {
                            fidelity.push(l);
                        }
                    }
                    page["model"] = model;
                    page["alt"] = json!(alt);
                    page["fidelityLoss"] = json!(lost);
                }
                Rendered::Fallback { reason, detail } => {
                    page["state"] = json!("fallback");
                    page["reason"] = json!(reason);
                    page["detail"] = json!(detail);
                }
            }
            Page {
                kind: "table",
                mime: "application/json",
                bytes: serde_json::to_vec(&page).expect("JSON of a model"),
                width: None,
                height: None,
                truncated: false,
            }
        })
        .collect();
    fidelity.truncate(10);
    Derivation::Available {
        format: name,
        pages,
        truncated,
        fidelity,
    }
}

/// The derivative DTO of a profile: the viewer's identity and bounds instead of the inert formats.
fn shape(dto: &mut Value, p: &Profile, viewer: Option<Viewer>) {
    if let Some(o) = dto.as_object_mut() {
        o.remove("availableFormats");
        let bounds = match viewer {
            Some(v) => v.bounds(),
            None => super::html_excerpt::bounds(),
        };
        o.insert(
            "viewer".into(),
            json!({"profile":p.profile,"build":p.build,"bounds":bounds}),
        );
    }
}

pub(super) async fn status(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, name)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let (p, viewer) = profile(&name)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let mut dto = locate(&mut ctx, &key, &sel, false, p).await?;
        shape(&mut dto, p, viewer);
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// Render (or find) the viewer derivative: a reviewer's action, like the inert render.
pub(super) async fn render(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, name)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "task.review").await?;
        let key = uuid_param("taskId", &key)?;
        let (p, viewer) = profile(&name)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let mut dto = locate(&mut ctx, &key, &sel, true, p).await?;
        shape(&mut dto, p, viewer);
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// One page of a profile's derivative: a viewer block, or a page of HTML excerpt blocks.
pub(super) async fn page(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((key, name, n)): Path<(String, String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let (p, viewer) = profile(&name)?;
        let sel = parse(raw.as_deref().unwrap_or(""), true)?;
        let (summary, bytes, did, n) = stored_page(&mut ctx, &key, &n, &sel, p).await?;
        ctx.tx.commit().await?;
        if summary["kind"] != "table" {
            return Err(Problem::Internal);
        }
        let body: Value = serde_json::from_slice(&bytes).map_err(|_| Problem::Internal)?;
        let (block, html) = if viewer.is_some() {
            (body, Value::Null)
        } else {
            (Value::Null, body)
        };
        Ok::<_, Problem>(
            (
                HEADERS,
                Entity(json!({"derivativeId":did,"profile":p.profile,"page":n,
                    "sha256":summary["sha256"],"truncated":summary["truncated"],
                    "block":block,"html":html})),
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// Text width estimate (monospace-like, in px at 13px) used by the diagram layouts.
pub(super) fn text_width(s: &str) -> u32 {
    s.lines()
        .map(|l| l.chars().count() as u32)
        .max()
        .unwrap_or(0)
        * 8
}

/// `s` cut to `max` characters, with whether it was cut.
pub(super) fn clip(s: &str, max: usize) -> (String, bool) {
    if s.chars().count() <= max {
        (s.to_owned(), false)
    } else {
        let mut t: String = s.chars().take(max.saturating_sub(1)).collect();
        t.push('…');
        (t, true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pages(d: &Derivation) -> Vec<Value> {
        match d {
            Derivation::Available { pages, .. } => pages
                .iter()
                .map(|p| serde_json::from_slice(&p.bytes).unwrap())
                .collect(),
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
    fn whole_files_and_markdown_fences_are_blocks() {
        let md = "# Notes\n\n```mermaid\ngraph TD\nA-->B\n```\n\n```js\n```mermaid\n```\n\n$$\na^2\n$$\n\n```wavedrom\n{signal:[{name:'clk',wave:'p..'}]}\n```\n";
        let m = pages(&derive(
            Viewer::Mermaid,
            TEXT,
            Some("docs/a.md"),
            md.as_bytes(),
        ));
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["origin"], json!({"kind":"block","line":4}));
        assert_eq!(m[0]["state"], "rendered");
        let x = pages(&derive(Viewer::Math, TEXT, Some("a.md"), md.as_bytes()));
        assert_eq!(x.len(), 1);
        assert_eq!(x[0]["source"], "a^2");
        let w = pages(&derive(Viewer::Wavedrom, TEXT, Some("a.md"), md.as_bytes()));
        assert_eq!(w.len(), 1);
        let whole = pages(&derive(
            Viewer::Mermaid,
            TEXT,
            Some("flow.mmd"),
            b"graph LR\nA-->B\n",
        ));
        assert_eq!(whole[0]["origin"]["kind"], "file");
        assert_eq!(
            pages(&derive(
                Viewer::Math,
                TEXT,
                Some("f.tex"),
                b"x \\[ \\frac12 \\] y"
            ))[0]["source"],
            "\\frac12"
        );
    }

    #[test]
    fn sources_a_viewer_does_not_read_are_refused() {
        assert_eq!(
            refused(&derive(Viewer::Mermaid, TEXT, Some("a.rs"), b"graph TD")),
            ("unsupported", "not_viewer_source")
        );
        assert_eq!(
            refused(&derive(Viewer::Mermaid, TEXT, Some("a.md"), b"# none")),
            ("unsupported", "no_viewer_content")
        );
        assert_eq!(
            refused(&derive(Viewer::Math, "image/png", Some("a.math"), b"x")),
            ("unsupported", "not_viewer_source")
        );
        assert_eq!(
            refused(&derive(Viewer::Math, TEXT, Some("a.math"), b"%PDF-1.4")),
            ("corrupted", "type_mismatch")
        );
        assert_eq!(
            refused(&derive(Viewer::Math, TEXT, Some("a.math"), &[0xff, 0x41])),
            ("corrupted", "invalid_encoding")
        );
        let big = "x".repeat(SOURCE_MAX + 1);
        assert_eq!(
            refused(&derive(Viewer::Math, TEXT, Some("a.math"), big.as_bytes())),
            ("unsupported", "exceeds_limits")
        );
    }

    #[test]
    fn blocks_beyond_the_bound_are_cut_and_reported() {
        let md = "```mermaid\ngraph TD\nA-->B\n```\n".repeat(BLOCKS_MAX + 3);
        match derive(Viewer::Mermaid, TEXT, Some("a.md"), md.as_bytes()) {
            Derivation::Available {
                pages, truncated, ..
            } => {
                assert_eq!(pages.len(), BLOCKS_MAX);
                assert!(truncated);
            }
            Derivation::Refused { .. } => panic!(),
        }
    }

    #[test]
    fn one_bad_block_falls_back_without_hiding_the_others() {
        let md = "```mermaid\ngraph TD\nA-->B\n```\n```mermaid\npie title x\n```\n";
        let p = pages(&derive(Viewer::Mermaid, TEXT, Some("a.md"), md.as_bytes()));
        assert_eq!(p[0]["state"], "rendered");
        assert_eq!(p[1]["state"], "fallback");
        assert_eq!(p[1]["reason"], "diagram_type_not_qualified");
        assert_eq!(p[1]["source"], "pie title x\n");
    }

    #[test]
    fn clip_marks_cut_text() {
        assert_eq!(clip("abc", 5), ("abc".into(), false));
        assert_eq!(clip("abcdef", 4), ("abc…".into(), true));
    }
}
