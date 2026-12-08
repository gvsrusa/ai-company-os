//! The deck validator (ADR-0238 addendum), written apart from the producer.
//!
//! What must be in the deck comes only from the request's spec and the pinned input bytes (hashed
//! here again). The delivered archive is opened with this module's own bounded reader (entry,
//! size and expansion bounds; macros, embedded programs, ActiveX and relationships that leave the
//! package are refused) and the 23a validator's XML scanner — never the writer. Each slide is read
//! back from the presentation's slide list: its key, title and bullet text, every named shape
//! with its geometry and text, chart types and values (and the embedded workbook's cells, opened
//! with the workbook validator's reader), each picture's bytes and alternative text, and any
//! Morph transition with the objects it pairs. Reader receipts are compared here too.
use super::super::spreadsheet::xlsx::{self, Ev, events};
use super::{DeckIn, PITCH_SECTIONS};
use serde_json::{Value as Json, json};
use std::collections::{BTreeMap, HashMap};
use std::io::Read as _;

const ENTRIES_MAX: usize = 400;
const ENTRY_BYTES_MAX: u64 = 16 * 1024 * 1024;
const TOTAL_BYTES_MAX: u64 = 64 * 1024 * 1024;
const RATIO_MAX: u64 = 200;

/// Validator check identifiers and labels, in the order they run (`DECK_CHECKS`).
pub(in crate::resources) const CHECKS: &[(&str, &str)] = &[
    ("archive_safe", "The archive is bounded and carries no macros, embedded programs or links outside the deck"),
    ("package", "It is a presentation (not macro-enabled) whose slides, layout, master and theme are in place"),
    ("slide_order", "The slides appear in the reviewed order"),
    ("slide_text", "Each slide's title and bullets are editable text matching the request"),
    ("editable_objects", "Each requested shape is a named, editable object with its text, and no slide is a flattened picture"),
    ("charts", "Each chart is a native chart whose values and embedded data match the request"),
    ("media", "Each image is the pinned input's exact bytes with its alternative text"),
    ("source_links", "Each slide records the digest of the input it was drawn from"),
    ("pitch_order", "The pitch sections appear in the reviewed order"),
    ("transitions", "Each requested Morph transition is present and pairs an object with the previous slide"),
];

#[derive(Debug, Clone)]
pub(in crate::resources) struct Check {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub(in crate::resources) struct Validation {
    pub passed: bool,
    pub checks: Vec<Check>,
    pub expected: Json,
}

impl Validation {
    pub(in crate::resources) fn checks_json(&self) -> Json {
        json!(self.checks.iter().map(|c| json!({"id":c.id,"outcome":if c.passed {"passed"} else {"failed"},"detail":c.detail})).collect::<Vec<_>>())
    }
}

fn local(n: &str) -> &str {
    n.rsplit(':').next().unwrap_or(n)
}

fn attr(attrs: &[(&str, String)], key: &str) -> Option<String> {
    attrs.iter().find(|(k, _)| local(k) == key).map(|(_, v)| v.clone())
}

fn sha(b: &[u8]) -> String {
    format!("sha256:{}", hex::encode(ring::digest::digest(&ring::digest::SHA256, b)))
}

/// The opened package: every entry by name.
pub(in crate::resources) struct Package {
    files: HashMap<String, Vec<u8>>,
}

/// Open and screen the archive (`archive_safe`).
pub(in crate::resources) fn open(bytes: &[u8]) -> Result<Package, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("Not a readable ZIP archive: {e}"))?;
    if zip.len() > ENTRIES_MAX {
        return Err(format!("The archive has {} entries (at most {ENTRIES_MAX}).", zip.len()));
    }
    let mut files = HashMap::new();
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| format!("Entry {i} is unreadable: {e}"))?;
        let name = f.name().map_err(|e| format!("Entry {i} has no readable name: {e}"))?.into_owned();
        if name.starts_with('/') || name.split('/').any(|p| p == "..") || name.contains('\\') {
            return Err(format!("Unsafe entry name “{name}”."));
        }
        let lower = name.to_ascii_lowercase();
        if lower.ends_with("vbaproject.bin") || lower.contains("vbadata") {
            return Err("The deck carries a macro project.".into());
        }
        if lower.starts_with("ppt/activex/") || lower.ends_with(".bin") || lower.contains("oleobject") {
            return Err(format!("The deck embeds a program or OLE object ({name})."));
        }
        let declared = f.size();
        if declared > ENTRY_BYTES_MAX || declared > f.compressed_size().max(1).saturating_mul(RATIO_MAX).max(64 * 1024) {
            return Err(format!("Entry “{name}” expands too far."));
        }
        total += declared;
        if total > TOTAL_BYTES_MAX {
            return Err("The archive expands past its bound.".into());
        }
        if f.is_dir() {
            continue;
        }
        let mut buf = Vec::with_capacity(declared as usize);
        (&mut f)
            .take(declared + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("Entry “{name}” is damaged: {e}"))?;
        if buf.len() as u64 != declared {
            return Err(format!("Entry “{name}” misstates its size."));
        }
        files.insert(name, buf);
    }
    for (name, b) in &files {
        if name.ends_with(".rels") {
            let s = String::from_utf8_lossy(b);
            for e in events(&s)? {
                if let Ev::Open(tag, a, _) = e {
                    if local(tag) == "Relationship" && attr(&a, "TargetMode").is_some_and(|m| m.eq_ignore_ascii_case("External")) {
                        return Err(format!("A relationship in {name} points outside the deck."));
                    }
                }
            }
        }
    }
    Ok(Package { files })
}

impl Package {
    fn text(&self, name: &str) -> Result<String, String> {
        let b = self.files.get(name).ok_or_else(|| format!("The deck has no {name}."))?;
        String::from_utf8(b.clone()).map_err(|_| format!("{name} is not UTF-8."))
    }

    /// Relationship id → (type, resolved part path) of `part`.
    fn rels(&self, part: &str) -> Result<HashMap<String, (String, String)>, String> {
        let (dir, file) = part.rsplit_once('/').unwrap_or(("", part));
        let path = if dir.is_empty() { format!("_rels/{file}.rels") } else { format!("{dir}/_rels/{file}.rels") };
        let mut out = HashMap::new();
        let Ok(xml) = self.text(&path) else { return Ok(out) };
        for e in events(&xml)? {
            if let Ev::Open(tag, a, _) = e {
                if local(tag) == "Relationship" {
                    if let (Some(id), Some(ty), Some(t)) = (attr(&a, "Id"), attr(&a, "Type"), attr(&a, "Target")) {
                        out.insert(id, (ty, resolve(dir, &t)));
                    }
                }
            }
        }
        Ok(out)
    }
}

fn resolve(dir: &str, target: &str) -> String {
    if let Some(abs) = target.strip_prefix('/') {
        return abs.to_owned();
    }
    let mut parts: Vec<&str> = if dir.is_empty() { vec![] } else { dir.split('/').collect() };
    for seg in target.split('/') {
        match seg {
            ".." => {
                parts.pop();
            }
            "." | "" => {}
            s => parts.push(s),
        }
    }
    parts.join("/")
}

/// One shape as read back: (name, placeholder, preset geometry, paragraphs).
#[derive(Debug, Clone, Default)]
pub(in crate::resources) struct ShapeOut {
    pub name: String,
    pub ph: Option<String>,
    pub prst: Option<String>,
    pub paras: Vec<String>,
    /// (x, y, cx, cy) in EMU when the shape states it.
    pub xfrm: Option<(u64, u64, u64, u64)>,
}

#[derive(Debug, Clone, Default)]
pub(in crate::resources) struct SlideOut {
    pub key: String,
    pub shapes: Vec<ShapeOut>,
    /// (alternative text, relationship id, extent).
    pub pics: Vec<(String, String, Option<(u64, u64)>)>,
    /// Relationship ids of chart frames.
    pub charts: Vec<String>,
    pub morph: bool,
    pub fallback: bool,
    pub part: String,
}

fn parse_slide(xml: &str, part: &str) -> Result<SlideOut, String> {
    let mut s = SlideOut { part: part.to_owned(), ..Default::default() };
    let mut cur: Option<ShapeOut> = None;
    let mut pic: Option<(String, String, Option<(u64, u64)>)> = None;
    let mut in_t = false;
    let mut in_choice = false;
    let mut in_fallback = false;
    let mut in_transition = false;
    for e in events(xml)? {
        match e {
            Ev::Open(tag, a, empty) => match local(tag) {
                "cSld" => s.key = attr(&a, "name").unwrap_or_default(),
                "sp" if !empty => cur = Some(ShapeOut::default()),
                "pic" if !empty => pic = Some((String::new(), String::new(), None)),
                "cNvPr" => {
                    if let Some(c) = cur.as_mut() {
                        if c.name.is_empty() {
                            c.name = attr(&a, "name").unwrap_or_default();
                        }
                    } else if let Some(p) = pic.as_mut() {
                        p.0 = attr(&a, "descr").unwrap_or_default();
                    }
                }
                "ph" => {
                    if let Some(c) = cur.as_mut() {
                        c.ph = Some(attr(&a, "type").unwrap_or_else(|| format!("idx{}", attr(&a, "idx").unwrap_or_default())));
                    }
                }
                "prstGeom" => {
                    if let Some(c) = cur.as_mut() {
                        c.prst = attr(&a, "prst");
                    }
                }
                "off" | "ext" => {
                    let (x, y) = if local(tag) == "off" { ("x", "y") } else { ("cx", "cy") };
                    let v = (
                        attr(&a, x).and_then(|v| v.parse().ok()),
                        attr(&a, y).and_then(|v| v.parse().ok()),
                    );
                    if let (Some(c), (Some(vx), Some(vy))) = (cur.as_mut(), v) {
                        let mut f = c.xfrm.unwrap_or_default();
                        if local(tag) == "off" { (f.0, f.1) = (vx, vy) } else { (f.2, f.3) = (vx, vy) }
                        c.xfrm = Some(f);
                    } else if let (Some(p), (Some(vx), Some(vy))) = (pic.as_mut(), v) {
                        if local(tag) == "ext" {
                            p.2 = Some((vx, vy));
                        }
                    }
                }
                "p" => {
                    if let Some(c) = cur.as_mut() {
                        c.paras.push(String::new());
                    }
                }
                "t" if !empty => in_t = true,
                "blip" => {
                    if let Some(p) = pic.as_mut() {
                        p.1 = attr(&a, "embed").unwrap_or_default();
                    }
                }
                "chart" => {
                    if let Some(id) = attr(&a, "id") {
                        s.charts.push(id);
                    }
                }
                "Choice" if !empty => in_choice = attr(&a, "Requires").is_some_and(|r| r.split(' ').any(|x| x == "p159")),
                "Fallback" if !empty => in_fallback = true,
                "transition" if !empty => in_transition = true,
                "morph" if in_transition && in_choice => s.morph = true,
                "fade" if in_transition && in_fallback => s.fallback = true,
                _ => {}
            },
            Ev::Close(tag) => match local(tag) {
                "sp" => {
                    if let Some(c) = cur.take() {
                        s.shapes.push(c);
                    }
                }
                "pic" => {
                    if let Some(p) = pic.take() {
                        s.pics.push(p);
                    }
                }
                "t" => in_t = false,
                "Choice" => in_choice = false,
                "Fallback" => in_fallback = false,
                "transition" => in_transition = false,
                _ => {}
            },
            Ev::Text(x) if in_t => {
                if let Some(p) = cur.as_mut().and_then(|c| c.paras.last_mut()) {
                    p.push_str(&x);
                }
            }
            Ev::Text(_) => {}
        }
    }
    Ok(s)
}

/// The chart as read back: (kind, categories, values, embedded workbook part).
fn parse_chart(pkg: &Package, part: &str) -> Result<(String, Vec<String>, Vec<String>, Option<String>), String> {
    let xml = pkg.text(part)?;
    let mut kind = String::new();
    let mut cats = Vec::new();
    let mut vals = Vec::new();
    let mut section = "";
    let mut in_v = false;
    let mut ext: Option<String> = None;
    for e in events(&xml)? {
        match e {
            Ev::Open(tag, a, empty) => match local(tag) {
                "barChart" => kind = "bar".into(),
                "barDir" if kind == "bar" => {
                    kind = if attr(&a, "val").as_deref() == Some("col") { "column".into() } else { "bar".into() };
                }
                "pieChart" => kind = "pie".into(),
                "cat" if !empty => section = "cat",
                "val" if !empty && section.is_empty() => section = "val",
                "v" if !empty => in_v = true,
                "externalData" => ext = attr(&a, "id"),
                _ => {}
            },
            Ev::Close(tag) => match local(tag) {
                "cat" | "val" => section = "",
                "v" => in_v = false,
                _ => {}
            },
            Ev::Text(x) if in_v => match section {
                "cat" => cats.push(x),
                "val" => vals.push(x),
                _ => {}
            },
            Ev::Text(_) => {}
        }
    }
    let rels = pkg.rels(part)?;
    let embedded = ext.and_then(|id| rels.get(&id).map(|(_, p)| p.clone()));
    Ok((kind, cats, vals, embedded))
}

fn num_eq(a: &str, b: &str) -> bool {
    matches!((a.trim().parse::<f64>(), b.trim().parse::<f64>()), (Ok(x), Ok(y)) if (x - y).abs() <= 1e-9 * x.abs().max(1.0))
}

/// What the deck must hold, from the spec and the pinned inputs only.
pub(in crate::resources) fn expected(d: &DeckIn, inputs: &[Vec<u8>]) -> Json {
    json!({"profile":d.profile,"slides":d.slides.iter().map(|s| json!({
        "key":s.key,"title":s.title,"bullets":s.bullets,
        "shapes":s.shapes.iter().map(|x| json!({"key":x.key,"kind":x.kind,"text":x.text})).collect::<Vec<_>>(),
        "chart":s.chart.as_ref().map(|c| json!({"kind":c.kind,"categories":c.categories,"values":c.values})),
        "image":s.image.as_ref().map(|m| json!({"sha256":inputs.get(m.input as usize).map(|b| sha(b)),"alt":m.alt})),
        "transition":s.transition,
        "source":s.source.and_then(|i| inputs.get(i as usize)).map(|b| sha(b)),
    })).collect::<Vec<_>>()})
}

struct Acc {
    checks: Vec<Check>,
}

impl Acc {
    fn put(&mut self, id: &'static str, failures: Vec<String>, ok: &str) {
        let passed = failures.is_empty();
        let detail = if passed {
            ok.to_owned()
        } else {
            let mut d = failures.into_iter().take(5).collect::<Vec<_>>().join(" ");
            d.truncate(d.char_indices().nth(990).map_or(d.len(), |(i, _)| i));
            d
        };
        self.checks.push(Check { id, passed, detail });
    }
}

/// Validate `deck` against `d` and the pinned `inputs` (in job order).
pub(in crate::resources) fn validate(d: &DeckIn, inputs: &[Vec<u8>], deck: &[u8]) -> Validation {
    let want = expected(d, inputs);
    let ids = super::checks_for(d);
    let mut acc = Acc { checks: Vec::new() };
    let pkg = match open(deck) {
        Ok(p) => p,
        Err(e) => {
            acc.put("archive_safe", vec![e], "");
            return finish(acc, &ids, want);
        }
    };
    acc.put("archive_safe", vec![], "The archive is bounded; no macro, embedded program or outside link.");
    let slides = match read_slides(&pkg) {
        Ok(s) => {
            acc.put("package", vec![], "A presentation with its slide list, layout, master and theme.");
            s
        }
        Err(e) => {
            acc.put("package", vec![e], "");
            return finish(acc, &ids, want);
        }
    };
    // slide_order
    let got: Vec<&str> = slides.iter().map(|s| s.key.as_str()).collect();
    let wanted: Vec<&str> = d.slides.iter().map(|s| s.key.as_str()).collect();
    acc.put(
        "slide_order",
        if got == wanted { vec![] } else { vec![format!("The deck's slides are {} instead of {}.", got.join(", "), wanted.join(", "))] },
        &format!("{} slides in the reviewed order.", wanted.len()),
    );
    let pairs: Vec<(&super::SlideIn, Option<&SlideOut>)> =
        d.slides.iter().map(|s| (s, slides.iter().find(|o| o.key == s.key))).collect();
    // slide_text
    let mut f = Vec::new();
    for (s, o) in &pairs {
        let Some(o) = o else {
            f.push(format!("Slide “{}” is missing.", s.key));
            continue;
        };
        match o.shapes.iter().find(|x| x.ph.as_deref() == Some("title")) {
            Some(t) if t.paras.join("\n") == s.title => {}
            Some(t) => f.push(format!("Slide “{}” is titled “{}” instead of “{}”.", s.key, t.paras.join(" "), s.title)),
            None => f.push(format!("Slide “{}” has no editable title.", s.key)),
        }
        let body = o.shapes.iter().find(|x| x.ph.as_deref() == Some("idx1"));
        let paras: Vec<String> = body.map(|b| b.paras.clone()).unwrap_or_default();
        if !s.bullets.is_empty() && paras != s.bullets {
            f.push(format!("Slide “{}”'s bullets read “{}”.", s.key, paras.join(" / ")));
        }
        if s.bullets.is_empty() && body.is_some() {
            f.push(format!("Slide “{}” has bullets that were not requested.", s.key));
        }
    }
    acc.put("slide_text", f, "Every title and bullet is editable text as requested.");
    // editable_objects
    let mut f = Vec::new();
    for (s, o) in &pairs {
        let Some(o) = o else { continue };
        for sh in &s.shapes {
            let prst = match sh.kind.as_str() {
                "ellipse" => "ellipse",
                "round_rect" => "roundRect",
                _ => "rect",
            };
            match o.shapes.iter().find(|x| x.name == format!("!!{}", sh.key)) {
                None => f.push(format!("Slide “{}” has no editable shape “{}”.", s.key, sh.key)),
                Some(x) => {
                    if x.prst.as_deref() != Some(prst) {
                        f.push(format!("Shape “{}/{}” is a {:?} instead of a {prst}.", s.key, sh.key, x.prst));
                    }
                    let text = x.paras.join("\n");
                    if text != sh.text {
                        f.push(format!("Shape “{}/{}” reads “{text}” instead of “{}”.", s.key, sh.key, sh.text));
                    }
                }
            }
        }
        let named = o.shapes.iter().filter(|x| x.name.starts_with("!!")).count();
        if named != s.shapes.len() {
            f.push(format!("Slide “{}” has {named} named shapes instead of {}.", s.key, s.shapes.len()));
        }
        // A picture covering the slide, where none was asked for, is a flattened rendering.
        let big = o.pics.iter().any(|(_, _, ext)| ext.is_some_and(|(cx, cy)| cx * cy >= super::SLIDE_CX * super::SLIDE_CY * 8 / 10));
        if big || o.pics.len() > usize::from(s.image.is_some()) {
            f.push(format!("Slide “{}” carries a picture that was not requested (a flattened slide?).", s.key));
        }
    }
    acc.put("editable_objects", f, "Every requested shape is a named, editable object with its text; no slide is flattened.");
    // charts
    if ids.iter().any(|(id, _)| *id == "charts") {
        let mut f = Vec::new();
        for (s, o) in &pairs {
            let (Some(c), Some(o)) = (&s.chart, o) else { continue };
            let rels = pkg.rels(&o.part).unwrap_or_default();
            let Some((_, part)) = o.charts.first().and_then(|id| rels.get(id)) else {
                f.push(format!("Slide “{}” has no native chart.", s.key));
                continue;
            };
            match parse_chart(&pkg, part) {
                Err(e) => f.push(format!("Slide “{}”'s chart is unreadable: {e}", s.key)),
                Ok((kind, cats, vals, embedded)) => {
                    if kind != c.kind {
                        f.push(format!("Slide “{}”'s chart is a {kind} chart instead of {}.", s.key, c.kind));
                    }
                    if cats != c.categories {
                        f.push(format!("Slide “{}”'s chart categories are {}.", s.key, cats.join(", ")));
                    }
                    if vals.len() != c.values.len() || !vals.iter().zip(&c.values).all(|(a, b)| num_eq(a, b)) {
                        f.push(format!("Slide “{}”'s chart values are {}.", s.key, vals.join(", ")));
                    }
                    match embedded.and_then(|p| pkg.files.get(&p)).map(|b| xlsx::open(b)) {
                        None => f.push(format!("Slide “{}”'s chart has no embedded data, so it cannot be edited.", s.key)),
                        Some(Err(e)) => f.push(format!("Slide “{}”'s chart data is unreadable: {}", s.key, e.detail)),
                        Some(Ok(book)) => {
                            let cells = book.cells("Sheet1").unwrap_or_default();
                            for (i, (cat, v)) in c.categories.iter().zip(&c.values).enumerate() {
                                let r = (i + 1) as u32;
                                let ok_cat = matches!(cells.get(&(r, 0)).map(|x| &x.value), Some(xlsx::Value::Text(t)) if t == cat);
                                let ok_val = matches!(cells.get(&(r, 1)).map(|x| &x.value), Some(xlsx::Value::Number(n)) if num_eq(&n.to_string(), v));
                                if !ok_cat || !ok_val {
                                    f.push(format!("Slide “{}”'s chart data row {} does not hold {cat} = {v}.", s.key, r + 1));
                                }
                            }
                        }
                    }
                }
            }
        }
        acc.put("charts", f, "Every chart is native, with the requested type, categories, values and editable data.");
    }
    // media
    if ids.iter().any(|(id, _)| *id == "media") {
        let mut f = Vec::new();
        for (s, o) in &pairs {
            let (Some(m), Some(o)) = (&s.image, o) else { continue };
            let want_sha = inputs.get(m.input as usize).map(|b| sha(b));
            let rels = pkg.rels(&o.part).unwrap_or_default();
            match o.pics.first() {
                None => f.push(format!("Slide “{}” has no picture.", s.key)),
                Some((alt, rid, _)) => {
                    let got = rels.get(rid).and_then(|(_, p)| pkg.files.get(p)).map(|b| sha(b));
                    if got.is_none() || got != want_sha {
                        f.push(format!("Slide “{}”'s picture is not the pinned input's bytes.", s.key));
                    }
                    if alt != &m.alt {
                        f.push(format!("Slide “{}”'s picture has alternative text “{alt}”.", s.key));
                    }
                }
            }
        }
        acc.put("media", f, "Every picture is the pinned input, byte for byte, with its alternative text.");
    }
    // source_links
    let props = custom_props(&pkg).unwrap_or_default();
    let mut f = Vec::new();
    for s in &d.slides {
        let want_src = s.source.and_then(|i| inputs.get(i as usize)).map(|b| sha(b));
        let got = props.get(&format!("aicos.source.{}", s.key)).cloned();
        if want_src != got {
            f.push(format!("Slide “{}” records source {:?} instead of {:?}.", s.key, got, want_src));
        }
    }
    acc.put("source_links", f, "Each slide's source digest is recorded in the deck.");
    // pitch_order
    if d.profile == "pitch" {
        let mut at = 0;
        for k in &got {
            if at < PITCH_SECTIONS.len() && *k == PITCH_SECTIONS[at] {
                at += 1;
            }
        }
        acc.put(
            "pitch_order",
            if at == PITCH_SECTIONS.len() { vec![] } else { vec![format!("The pitch section “{}” is missing or out of order.", PITCH_SECTIONS[at])] },
            "Problem, solution, market, business model, team and ask appear in order.",
        );
    }
    // transitions
    if ids.iter().any(|(id, _)| *id == "transitions") {
        let mut f = Vec::new();
        for (i, (s, o)) in pairs.iter().enumerate() {
            let Some(o) = o else { continue };
            let wanted = s.transition.as_deref() == Some("morph");
            if wanted && !o.morph {
                f.push(format!("Slide “{}” has no Morph transition.", s.key));
            }
            if wanted && !o.fallback {
                f.push(format!("Slide “{}”'s Morph has no fallback for readers without Morph.", s.key));
            }
            if !wanted && o.morph {
                f.push(format!("Slide “{}” has a Morph transition that was not requested.", s.key));
            }
            if wanted && i > 0 {
                let prev: Vec<&str> = pairs[i - 1].1.map(|p| p.shapes.iter().map(|x| x.name.as_str()).filter(|n| n.starts_with("!!")).collect()).unwrap_or_default();
                if !o.shapes.iter().any(|x| x.name.starts_with("!!") && prev.contains(&x.name.as_str())) {
                    f.push(format!("Slide “{}”'s Morph pairs no object with the previous slide.", s.key));
                }
            }
        }
        acc.put("transitions", f, "Every requested Morph transition is present with its fallback and paired objects.");
    }
    finish(acc, &ids, want)
}

fn finish(acc: Acc, ids: &[(&'static str, &'static str)], expected: Json) -> Validation {
    let mut checks = acc.checks;
    // Checks that could not run because an earlier one failed are failed, never skipped.
    for (id, _) in ids {
        if !checks.iter().any(|c| c.id == *id) {
            checks.push(Check { id, passed: false, detail: "Not reached: the deck could not be read.".into() });
        }
    }
    checks.sort_by_key(|c| ids.iter().position(|(id, _)| *id == c.id).unwrap_or(usize::MAX));
    checks.retain(|c| ids.iter().any(|(id, _)| *id == c.id));
    Validation { passed: checks.iter().all(|c| c.passed), checks, expected }
}

fn read_slides(pkg: &Package) -> Result<Vec<SlideOut>, String> {
    let types = pkg.text("[Content_Types].xml")?;
    let lower = types.to_ascii_lowercase();
    if lower.contains("macroenabled") {
        return Err("The deck declares a macro-enabled type.".into());
    }
    if !types.contains("application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml") {
        return Err("The package does not declare a presentation.".into());
    }
    let root = pkg.rels("")?;
    let main = root
        .values()
        .find(|(t, _)| t.ends_with("/officeDocument"))
        .map(|(_, p)| p.clone())
        .ok_or("The package names no main document.")?;
    let pres = pkg.text(&main)?;
    let rels = pkg.rels(&main)?;
    for need in ["/slideMaster", "/theme"] {
        if !rels.values().any(|(t, p)| t.ends_with(need) && pkg.files.contains_key(p)) {
            return Err(format!("The presentation has no {}.", need.trim_start_matches('/')));
        }
    }
    let mut out = Vec::new();
    let mut in_list = false;
    for e in events(&pres)? {
        match e {
            Ev::Open(tag, _, false) if local(tag) == "sldIdLst" => in_list = true,
            Ev::Close(tag) if local(tag) == "sldIdLst" => in_list = false,
            Ev::Open(tag, a, _) if in_list && local(tag) == "sldId" => {
                // The relationship id (`r:id`), not the slide's numeric `id`.
                let id = a.iter().find(|(k, _)| k.contains(':') && local(k) == "id").map(|(_, v)| v.clone());
                let part = id.and_then(|id| rels.get(&id).map(|(_, p)| p.clone())).ok_or("A slide in the list has no part.")?;
                let xml = pkg.text(&part)?;
                let s = parse_slide(&xml, &part)?;
                let srels = pkg.rels(&part)?;
                if !srels.values().any(|(t, p)| t.ends_with("/slideLayout") && pkg.files.contains_key(p)) {
                    return Err(format!("Slide {part} has no layout."));
                }
                out.push(s);
            }
            _ => {}
        }
    }
    if out.is_empty() {
        return Err("The presentation lists no slides.".into());
    }
    Ok(out)
}

fn custom_props(pkg: &Package) -> Result<BTreeMap<String, String>, String> {
    let xml = pkg.text("docProps/custom.xml")?;
    let mut out = BTreeMap::new();
    let mut name: Option<String> = None;
    let mut in_v = false;
    for e in events(&xml)? {
        match e {
            Ev::Open(tag, a, _) if local(tag) == "property" => name = attr(&a, "name"),
            Ev::Open(tag, _, false) if local(tag) == "lpwstr" => in_v = true,
            Ev::Close(tag) if local(tag) == "lpwstr" => in_v = false,
            Ev::Text(x) if in_v => {
                if let Some(n) = name.take() {
                    out.insert(n, x);
                }
            }
            _ => {}
        }
    }
    Ok(out)
}

/// What a reader receipt reports (`DeckReaderReceiptCreate.observation`), already shape-checked.
pub(in crate::resources) enum Observation {
    EditReopen {
        slide_order: Vec<String>,
        edit_slide: String,
        edit_object: String,
        edit_text: String,
        after_order: Vec<String>,
        after_texts: BTreeMap<String, String>,
        after_transitions: BTreeMap<String, String>,
    },
    OpenRender {
        presentation_mode: bool,
        morph_played: BTreeMap<String, bool>,
    },
}

/// Compare a receipt with the spec. `Err` names an edit target the deck does not have.
pub(in crate::resources) fn compare_receipt(d: &DeckIn, o: &Observation, losses: &[String]) -> Result<Vec<String>, String> {
    let keys: Vec<String> = d.slides.iter().map(|s| s.key.clone()).collect();
    let morphs = d.morph_slides();
    let mut m: Vec<String> = losses.iter().map(|l| format!("the reader stated a loss: {l}")).collect();
    match o {
        Observation::EditReopen { slide_order, edit_slide, edit_object, edit_text, after_order, after_texts, after_transitions } => {
            let slide = d.slides.iter().find(|s| &s.key == edit_slide).ok_or_else(|| format!("The deck has no slide “{edit_slide}”."))?;
            if edit_object != "title" && !slide.shapes.iter().any(|x| &x.key == edit_object) {
                return Err(format!("Slide “{edit_slide}” has no object “{edit_object}” (use title or a shape key)."));
            }
            if slide_order != &keys {
                m.push(format!("on opening, the reader listed slides {} instead of {}", slide_order.join(", "), keys.join(", ")));
            }
            if after_order != &keys {
                m.push(format!("after the edit and reopen, the slides read {} instead of {}", after_order.join(", "), keys.join(", ")));
            }
            for s in &d.slides {
                let mut objs: Vec<(String, &str)> = vec![(format!("{}/title", s.key), s.title.as_str())];
                objs.extend(s.shapes.iter().map(|x| (format!("{}/{}", s.key, x.key), x.text.as_str())));
                for (k, want) in objs {
                    let want = if k == format!("{edit_slide}/{edit_object}") { edit_text.as_str() } else { want };
                    match after_texts.get(&k) {
                        None => m.push(format!("after reopening, {k} was not readable as editable text")),
                        Some(got) if got != want => m.push(format!("after reopening, {k} reads “{got}” instead of “{want}”")),
                        Some(_) => {}
                    }
                }
            }
            for k in &morphs {
                match after_transitions.get(*k).map(String::as_str) {
                    Some("morph") => {}
                    Some(other) => m.push(format!("after reopening, the reader flattened the Morph transition on slide {k} to {other}")),
                    None => m.push(format!("after reopening, the reader reported no transition for slide {k}")),
                }
            }
        }
        Observation::OpenRender { presentation_mode, morph_played } => {
            if !presentation_mode {
                m.push("the deck was not shown in presentation mode".into());
            }
            if morphs.is_empty() {
                m.push("this deck requests no Morph transition, so there is no playback to observe".into());
            }
            for k in &morphs {
                match morph_played.get(*k) {
                    Some(true) => {}
                    Some(false) => m.push(format!("Morph did not play into slide {k}")),
                    None => m.push(format!("Morph playback into slide {k} was not observed")),
                }
            }
        }
    }
    Ok(m)
}

#[cfg(test)]
mod tests {
    use super::super::producer::produce;
    use super::super::tests::{morph, pitch, png};
    use super::*;
    use std::io::Write as _;

    fn shas(inputs: &[Vec<u8>]) -> Vec<String> {
        inputs.iter().map(|b| sha(b)).collect()
    }

    fn rewrite(deck: &[u8], f: impl Fn(&str, Vec<u8>) -> Option<Vec<u8>>, extra: &[(&str, &[u8])]) -> Vec<u8> {
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(deck)).unwrap();
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let o = zip::write::SimpleFileOptions::default();
        for i in 0..z.len() {
            let mut e = z.by_index(i).unwrap();
            let name = e.name().unwrap().into_owned();
            let mut b = Vec::new();
            e.read_to_end(&mut b).unwrap();
            if let Some(b) = f(&name, b) {
                w.start_file(name.as_str(), o).unwrap();
                w.write_all(&b).unwrap();
            }
        }
        for (n, b) in extra {
            w.start_file(*n, o).unwrap();
            w.write_all(b).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn failed(v: &Validation) -> Vec<&str> {
        v.checks.iter().filter(|c| !c.passed).map(|c| c.id).collect()
    }

    #[test]
    fn a_produced_pitch_deck_passes_every_check() {
        let d = pitch();
        let inputs = vec![png(320, 160)];
        let p = produce(&d, &inputs, &shas(&inputs), 5_000_000).unwrap();
        let v = validate(&d, &inputs, &p.deck);
        assert!(v.passed, "{:?}", v.checks);
        let ids: Vec<&str> = v.checks.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["archive_safe", "package", "slide_order", "slide_text", "editable_objects", "charts", "media", "source_links", "pitch_order"]);
        assert_eq!((p.slides, p.charts, p.images, p.transitions), (7, 1, 1, 0));
        // Deterministic bytes.
        assert_eq!(produce(&d, &inputs, &shas(&inputs), 5_000_000).unwrap().deck, p.deck);
    }

    #[test]
    fn a_morph_deck_passes_and_a_flattened_one_fails() {
        let d = morph();
        let inputs = vec![png(320, 160)];
        let p = produce(&d, &inputs, &shas(&inputs), 5_000_000).unwrap();
        let v = validate(&d, &inputs, &p.deck);
        assert!(v.passed, "{:?}", v.checks);
        assert!(v.checks.iter().any(|c| c.id == "transitions"));
        let flat = rewrite(&p.deck, |n, b| {
            Some(if n == "ppt/slides/slide4.xml" {
                String::from_utf8(b).unwrap().replace("<p159:morph option=\"byObject\"/>", "<p:fade/>").into_bytes()
            } else {
                b
            })
        }, &[]);
        assert_eq!(failed(&validate(&d, &inputs, &flat)), vec!["transitions"]);
    }

    #[test]
    fn a_changed_image_text_or_value_is_caught() {
        let d = pitch();
        let inputs = vec![png(320, 160)];
        let p = produce(&d, &inputs, &shas(&inputs), 5_000_000).unwrap();
        let other = vec![png(321, 160)];
        assert_eq!(failed(&validate(&d, &other, &p.deck)), vec!["media", "source_links"]);
        let edited = rewrite(&p.deck, |n, b| {
            Some(if n == "ppt/slides/slide3.xml" {
                String::from_utf8(b).unwrap().replace("Our answer", "Changed").into_bytes()
            } else if n == "ppt/charts/chart1.xml" {
                String::from_utf8(b).unwrap().replace("<c:v>20</c:v>", "<c:v>21</c:v>").into_bytes()
            } else {
                b
            })
        }, &[]);
        assert_eq!(failed(&validate(&d, &inputs, &edited)), vec!["editable_objects", "charts"]);
    }

    #[test]
    fn macros_external_links_and_flattened_slides_are_refused() {
        let d = pitch();
        let inputs = vec![png(320, 160)];
        let p = produce(&d, &inputs, &shas(&inputs), 5_000_000).unwrap();
        let mac = rewrite(&p.deck, |_, b| Some(b), &[("ppt/vbaProject.bin", b"x")]);
        assert_eq!(failed(&validate(&d, &inputs, &mac)).first(), Some(&"archive_safe"));
        let ext = rewrite(&p.deck, |n, b| {
            Some(if n == "ppt/slides/_rels/slide2.xml.rels" {
                String::from_utf8(b).unwrap().replace(
                    "</Relationships>",
                    "<Relationship Id=\"rId9\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"https://x.test\" TargetMode=\"External\"/></Relationships>",
                ).into_bytes()
            } else {
                b
            })
        }, &[]);
        let v = validate(&d, &inputs, &ext);
        assert!(!v.passed);
        assert!(v.checks[0].detail.contains("outside"));
        // Replace a slide's shapes with one full-slide picture.
        let flat = rewrite(&p.deck, |n, b| {
            Some(if n == "ppt/slides/slide3.xml" {
                let s = String::from_utf8(b).unwrap();
                let start = s.find("<p:sp><p:nvSpPr><p:cNvPr id=\"4\"").unwrap();
                let end = s.find("</p:spTree>").unwrap();
                format!("{}<p:pic><p:nvPicPr><p:cNvPr id=\"9\" name=\"Slide\" descr=\"\"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed=\"rId1\"/></p:blipFill><p:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"12192000\" cy=\"6858000\"/></a:xfrm></p:spPr></p:pic>{}", &s[..start], &s[end..]).into_bytes()
            } else {
                b
            })
        }, &[]);
        assert!(failed(&validate(&d, &inputs, &flat)).contains(&"editable_objects"));
    }

    #[test]
    fn receipts_compare_edits_and_flattened_morph() {
        let d = morph();
        let keys: Vec<String> = d.slides.iter().map(|s| s.key.clone()).collect();
        let mut texts = BTreeMap::new();
        for s in &d.slides {
            texts.insert(format!("{}/title", s.key), s.title.clone());
            for x in &s.shapes {
                texts.insert(format!("{}/{}", s.key, x.key), x.text.clone());
            }
        }
        texts.insert("solution/box".into(), "Edited".into());
        let mut tr = BTreeMap::new();
        tr.insert("solution-zoom".to_owned(), "morph".to_owned());
        let ok = Observation::EditReopen {
            slide_order: keys.clone(),
            edit_slide: "solution".into(),
            edit_object: "box".into(),
            edit_text: "Edited".into(),
            after_order: keys.clone(),
            after_texts: texts.clone(),
            after_transitions: tr.clone(),
        };
        assert_eq!(compare_receipt(&d, &ok, &[]).unwrap(), Vec::<String>::new());
        tr.insert("solution-zoom".into(), "fade".into());
        let flat = Observation::EditReopen {
            slide_order: keys.clone(),
            edit_slide: "solution".into(),
            edit_object: "box".into(),
            edit_text: "Edited".into(),
            after_order: keys.clone(),
            after_texts: texts,
            after_transitions: tr,
        };
        let m = compare_receipt(&d, &flat, &[]).unwrap();
        assert!(m[0].contains("flattened the Morph"), "{m:?}");
        let bad = Observation::EditReopen {
            slide_order: keys.clone(),
            edit_slide: "nope".into(),
            edit_object: "title".into(),
            edit_text: "x".into(),
            after_order: keys,
            after_texts: BTreeMap::new(),
            after_transitions: BTreeMap::new(),
        };
        assert!(compare_receipt(&d, &bad, &[]).is_err());
        let mut played = BTreeMap::new();
        played.insert("solution-zoom".to_owned(), true);
        let render = Observation::OpenRender { presentation_mode: true, morph_played: played };
        assert!(compare_receipt(&d, &render, &[]).unwrap().is_empty());
        let none = Observation::OpenRender { presentation_mode: true, morph_played: BTreeMap::new() };
        assert!(compare_receipt(&d, &none, &[]).unwrap()[0].contains("not observed"));
    }
}
