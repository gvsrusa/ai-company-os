//! Cowork 23d (ADR-0238 addendum): the presentation-deck lane of artifact production.
//!
//! A deck job is the shared 23a job (format `pptx`, output role `deck`) with a deck spec: ordered
//! slides of editable text, shapes and charts, optional pinned images, and requested Morph
//! transitions. [`producer`] writes the PresentationML package itself (no template, no process, no
//! network); [`validator`] is written apart from it, opens the delivered archive with its own
//! bounded reader and compares every slide, object, chart value, media digest and transition with
//! what the spec and the pinned inputs say must be there.
//!
//! Each feature is qualified on its own ([`FEATURES`]):
//! - `editable_deck` and `pitch_order`: produced, validated and edit/reopen-checked here.
//! - `morph`: the transition and its object pairing are written and structurally validated; its
//!   *playback* is only ever recorded from a reader receipt naming a Morph-capable reader. No such
//!   reader runs on this platform, so until a reviewer records one the feature is "not run".
//! - `model3d`: unsupported. Pinned inputs cannot hold a 3D model (no glTF media type is admitted)
//!   and no reader that can inspect one is available, so a request for it is refused before
//!   anything runs, and the profile `morph_3d` with it.
pub(in crate::resources) mod flow;
pub(in crate::resources) mod producer;
pub(in crate::resources) mod validator;

use super::*;

pub(in crate::resources) const PRODUCER_BUILD: &str = "aicos-pptx-producer@2026.12.1";
pub(in crate::resources) const VALIDATOR_BUILD: &str = "aicos-pptx-validator@2026.12.1";
/// What writes the package (recorded as provenance; the validator does not use it).
pub(in crate::resources) const WRITER: &str = "aicos-presentationml-writer@2026.12.1+zip@9.8.2";
pub(in crate::resources) const PPTX_MIME: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation";

pub(in crate::resources) const PROFILES: &[&str] = &["presentation", "pitch", "morph", "morph_3d"];
/// The sections a pitch deck covers, in this order (other slides may sit between them).
pub(in crate::resources) const PITCH_SECTIONS: &[&str] =
    &["problem", "solution", "market", "business-model", "team", "ask"];
pub(in crate::resources) const SLIDES_MAX: usize = 30;
pub(in crate::resources) const BULLETS_MAX: usize = 12;
pub(in crate::resources) const SHAPES_MAX: usize = 8;
pub(in crate::resources) const CATEGORIES_MAX: usize = 20;
/// Largest image (either side, in pixels) placed on a slide.
pub(in crate::resources) const IMAGE_SIDE_MAX: u32 = 8192;
/// 16:9 slide size in EMU.
pub(in crate::resources) const SLIDE_CX: u64 = 12_192_000;
pub(in crate::resources) const SLIDE_CY: u64 = 6_858_000;

/// Every feature a deck job reports, with how far it is qualified on this platform.
pub(in crate::resources) const FEATURES: &[(&str, &str, &str)] = &[
    (
        "editable_deck",
        "qualified",
        "Produced on the platform and validated slide by slide; an independent reader's edit and reopen is recorded as a receipt.",
    ),
    (
        "pitch_order",
        "qualified",
        "The pitch sections appear in the reviewed order; checked by the validator in the delivered deck.",
    ),
    (
        "morph",
        "structure_only",
        "The Morph transition and its paired objects are written and checked in the file. Playback has not been observed by any reader on this platform; it counts only once a reviewer records a receipt from a Morph-capable reader.",
    ),
    (
        "model3d",
        "unsupported",
        "No 3D model can be pinned as an input and no reader that can inspect one is available, so 3D objects are not produced.",
    ),
];

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct ShapeIn {
    pub key: String,
    pub kind: String,
    pub text: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct ChartIn {
    pub kind: String,
    pub title: String,
    pub categories: Vec<String>,
    pub values: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct MediaIn {
    /// Index into the job's pinned inputs.
    pub input: u32,
    pub alt: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct SlideIn {
    pub key: String,
    pub title: String,
    pub bullets: Vec<String>,
    pub shapes: Vec<ShapeIn>,
    pub chart: Option<ChartIn>,
    pub image: Option<MediaIn>,
    pub model3d: Option<MediaIn>,
    /// `morph` (from the previous slide) or none.
    pub transition: Option<String>,
    /// The pinned input this slide is drawn from (recorded in the deck's custom properties).
    pub source: Option<u32>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(in crate::resources) struct DeckIn {
    pub profile: String,
    pub title: String,
    pub slides: Vec<SlideIn>,
}

impl DeckIn {
    pub(in crate::resources) fn morph_slides(&self) -> Vec<&str> {
        self.slides
            .iter()
            .filter(|s| s.transition.as_deref() == Some("morph"))
            .map(|s| s.key.as_str())
            .collect()
    }
    pub(in crate::resources) fn wants_3d(&self) -> bool {
        self.profile == "morph_3d" || self.slides.iter().any(|s| s.model3d.is_some())
    }
}

fn issue(path: &str, message: &str) -> Value {
    crate::tenants::issue(path, message)
}

fn key_ok(k: &str) -> bool {
    (1..=32).contains(&k.len())
        && k.as_bytes()[0].is_ascii_lowercase()
        && k.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Text that XML 1.0 can carry and a reader shows as typed (no control characters).
fn text_ok(s: &str, min: usize, max: usize) -> bool {
    let n = s.chars().count();
    n >= min && n <= max && !s.chars().any(|c| c.is_control())
}

fn decimal_ok(s: &str) -> bool {
    let body = s.strip_prefix('-').unwrap_or(s);
    let (i, f) = body.split_once('.').unwrap_or((body, ""));
    (1..=15).contains(&i.len())
        && i.bytes().all(|b| b.is_ascii_digit())
        && (body.find('.').is_none() || (1..=6).contains(&f.len()))
        && f.bytes().all(|b| b.is_ascii_digit())
}

/// Structural validation of the deck spec against `inputs` pinned inputs. Paths are relative to
/// the request body (`deck.…`).
pub(in crate::resources) fn check_spec(d: &DeckIn, inputs: usize) -> Vec<Value> {
    let mut e = Vec::new();
    if !PROFILES.contains(&d.profile.as_str()) {
        e.push(issue("deck.profile", "Expected presentation, pitch, morph or morph_3d."));
    }
    if !text_ok(&d.title, 1, 200) {
        e.push(issue("deck.title", "Expected 1 to 200 characters."));
    }
    if d.slides.is_empty() || d.slides.len() > SLIDES_MAX {
        e.push(issue("deck.slides", "Expected 1 to 30 slides."));
    }
    let mut keys = std::collections::HashSet::new();
    for (i, s) in d.slides.iter().enumerate() {
        let p = |f: &str| format!("deck.slides.{i}.{f}");
        if !key_ok(&s.key) {
            e.push(issue(&p("key"), "Expected 1 to 32 lowercase letters, digits or hyphens, starting with a letter."));
        } else if !keys.insert(s.key.clone()) {
            e.push(issue(&p("key"), "Each slide key appears once."));
        }
        if !text_ok(&s.title, 1, 200) {
            e.push(issue(&p("title"), "Expected 1 to 200 characters."));
        }
        if s.bullets.len() > BULLETS_MAX {
            e.push(issue(&p("bullets"), "Expected at most 12 bullets."));
        }
        for (b, t) in s.bullets.iter().enumerate() {
            if !text_ok(t, 1, 500) {
                e.push(issue(&format!("deck.slides.{i}.bullets.{b}"), "Expected 1 to 500 characters."));
            }
        }
        if s.shapes.len() > SHAPES_MAX {
            e.push(issue(&p("shapes"), "Expected at most 8 shapes."));
        }
        let mut shape_keys = std::collections::HashSet::new();
        for (j, sh) in s.shapes.iter().enumerate() {
            let q = |f: &str| format!("deck.slides.{i}.shapes.{j}.{f}");
            if !key_ok(&sh.key) || sh.key == "title" || sh.key == "body" {
                e.push(issue(&q("key"), "Expected a shape key (not “title” or “body”)."));
            } else if !shape_keys.insert(sh.key.clone()) {
                e.push(issue(&q("key"), "Each shape key appears once on a slide."));
            }
            if !matches!(sh.kind.as_str(), "rect" | "ellipse" | "round_rect") {
                e.push(issue(&q("kind"), "Expected rect, ellipse or round_rect."));
            }
            if !text_ok(&sh.text, 0, 200) {
                e.push(issue(&q("text"), "Expected at most 200 characters."));
            }
            if sh.w == 0 || sh.h == 0 || sh.x + sh.w > 100 || sh.y + sh.h > 100 {
                e.push(issue(&q("w"), "The shape must lie on the slide (percent of its width and height)."));
            }
        }
        if let Some(c) = &s.chart {
            if !matches!(c.kind.as_str(), "column" | "bar" | "pie") {
                e.push(issue(&p("chart.kind"), "Expected column, bar or pie."));
            }
            if !text_ok(&c.title, 1, 100) {
                e.push(issue(&p("chart.title"), "Expected 1 to 100 characters."));
            }
            if c.categories.is_empty() || c.categories.len() > CATEGORIES_MAX {
                e.push(issue(&p("chart.categories"), "Expected 1 to 20 categories."));
            }
            if c.categories.iter().any(|x| !text_ok(x, 1, 100)) {
                e.push(issue(&p("chart.categories"), "Each category is 1 to 100 characters."));
            }
            if c.values.len() != c.categories.len() {
                e.push(issue(&p("chart.values"), "Give one value per category."));
            }
            if c.values.iter().any(|v| !decimal_ok(v)) {
                e.push(issue(&p("chart.values"), "Each value is a decimal such as 12.5."));
            } else if c.kind == "pie" && c.values.iter().any(|v| v.starts_with('-')) {
                e.push(issue(&p("chart.values"), "A pie chart's values are not negative."));
            }
            if s.image.is_some() {
                e.push(issue(&p("chart"), "A slide holds a chart or an image, not both."));
            }
        }
        for (f, m) in [("image", &s.image), ("model3d", &s.model3d)] {
            if let Some(m) = m {
                if m.input as usize >= inputs {
                    e.push(issue(&p(&format!("{f}.input")), "Name one of this request's inputs."));
                }
                if !text_ok(&m.alt, 1, 200) {
                    e.push(issue(&p(&format!("{f}.alt")), "Expected 1 to 200 characters of alternative text."));
                }
            }
        }
        if s.source.is_some_and(|x| x as usize >= inputs) {
            e.push(issue(&p("source"), "Name one of this request's inputs."));
        }
        match s.transition.as_deref() {
            None => {}
            Some("morph") => {
                if i == 0 {
                    e.push(issue(&p("transition"), "Morph needs a previous slide to morph from."));
                } else {
                    let prev: std::collections::HashSet<&str> =
                        d.slides[i - 1].shapes.iter().map(|x| x.key.as_str()).collect();
                    if !s.shapes.iter().any(|x| prev.contains(x.key.as_str())) {
                        e.push(issue(
                            &p("transition"),
                            "Morph needs a target: a shape with the same key on this slide and the previous one.",
                        ));
                    }
                }
                if !matches!(d.profile.as_str(), "morph" | "morph_3d") {
                    e.push(issue(&p("transition"), "Choose the Morph profile to request a Morph transition."));
                }
            }
            Some(_) => e.push(issue(&p("transition"), "Expected morph or null.")),
        }
    }
    if matches!(d.profile.as_str(), "morph" | "morph_3d") && d.morph_slides().is_empty() {
        e.push(issue("deck.profile", "The Morph profile needs at least one slide with a Morph transition."));
    }
    if d.profile == "pitch" {
        let mut at = 0;
        for s in &d.slides {
            if at < PITCH_SECTIONS.len() && s.key == PITCH_SECTIONS[at] {
                at += 1;
            }
        }
        if at < PITCH_SECTIONS.len() {
            e.push(issue(
                "deck.slides",
                &format!(
                    "A pitch deck has slides keyed {} in this order (missing or out of order from “{}”).",
                    PITCH_SECTIONS.join(", "),
                    PITCH_SECTIONS[at]
                ),
            ));
        }
    }
    e
}

/// The checks the validator runs for this spec, in order (`DECK_CHECKS` in the contract).
pub(in crate::resources) fn checks_for(d: &DeckIn) -> Vec<(&'static str, &'static str)> {
    let mut out: Vec<(&'static str, &'static str)> = validator::CHECKS
        .iter()
        .copied()
        .filter(|(id, _)| match *id {
            "pitch_order" => d.profile == "pitch",
            "transitions" => !d.morph_slides().is_empty(),
            "charts" => d.slides.iter().any(|s| s.chart.is_some()),
            "media" => d.slides.iter().any(|s| s.image.is_some()),
            _ => true,
        })
        .collect();
    out.dedup();
    out
}

/// The features this request asks for and how far each is qualified (`DeckFeature`).
pub(in crate::resources) fn features(d: &DeckIn) -> Vec<Value> {
    FEATURES
        .iter()
        .map(|(id, availability, detail)| {
            let requested = match *id {
                "editable_deck" => true,
                "pitch_order" => d.profile == "pitch",
                "morph" => !d.morph_slides().is_empty(),
                _ => d.wants_3d(),
            };
            json!({"feature":id,"requested":requested,"availability":availability,"detail":detail})
        })
        .collect()
}

/// A sniffed image input: (`png` | `jpeg`, width, height), or why it cannot be placed.
pub(in crate::resources) fn image_info(b: &[u8]) -> Result<(&'static str, u32, u32), &'static str> {
    if b.len() >= 24 && b.starts_with(b"\x89PNG\r\n\x1a\n") && &b[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        return bounded("png", w, h);
    }
    if b.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xFF {
                return Err("The JPEG image is damaged.");
            }
            let marker = b[i + 1];
            if marker == 0xFF {
                i += 1;
                continue;
            }
            let len = usize::from(u16::from_be_bytes([b[i + 2], b[i + 3]]));
            // Start-of-frame markers (not DHT C4, JPG C8 or DAC CC) carry the dimensions.
            if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
                let h = u32::from(u16::from_be_bytes([b[i + 5], b[i + 6]]));
                let w = u32::from(u16::from_be_bytes([b[i + 7], b[i + 8]]));
                return bounded("jpeg", w, h);
            }
            if len < 2 {
                return Err("The JPEG image is damaged.");
            }
            i += 2 + len;
        }
        return Err("The JPEG image has no frame header.");
    }
    Err("Only PNG and JPEG images can be placed on a slide.")
}

fn bounded(kind: &'static str, w: u32, h: u32) -> Result<(&'static str, u32, u32), &'static str> {
    if w == 0 || h == 0 || w > IMAGE_SIDE_MAX || h > IMAGE_SIDE_MAX {
        return Err("The image is larger than 8192 pixels on a side (or empty).");
    }
    Ok((kind, w, h))
}

#[cfg(test)]
pub(in crate::resources) mod tests {
    use super::*;

    pub(in crate::resources) fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        b
    }

    pub(in crate::resources) fn pitch() -> DeckIn {
        let slide = |key: &str, title: &str| SlideIn {
            key: key.into(),
            title: title.into(),
            bullets: vec![format!("{title} in one line")],
            shapes: vec![],
            chart: None,
            image: None,
            model3d: None,
            transition: None,
            source: None,
        };
        let mut slides = vec![slide("cover", "Acme")];
        for k in PITCH_SECTIONS {
            slides.push(slide(k, &k.replace('-', " ")));
        }
        slides[3].chart = Some(ChartIn {
            kind: "column".into(),
            title: "Market size".into(),
            categories: vec!["2025".into(), "2026".into()],
            values: vec!["12.5".into(), "20".into()],
        });
        slides[2].shapes = vec![ShapeIn {
            key: "box".into(),
            kind: "round_rect".into(),
            text: "Our answer".into(),
            x: 10,
            y: 60,
            w: 30,
            h: 20,
        }];
        slides[0].image = Some(MediaIn { input: 0, alt: "Acme logo".into() });
        slides[0].source = Some(0);
        DeckIn { profile: "pitch".into(), title: "Acme seed pitch".into(), slides }
    }

    pub(in crate::resources) fn morph() -> DeckIn {
        let mut d = pitch();
        d.profile = "morph".into();
        let mut next = d.slides[2].clone();
        next.key = "solution-zoom".into();
        next.shapes[0].x = 50;
        next.shapes[0].w = 40;
        next.transition = Some("morph".into());
        d.slides.insert(3, next);
        d
    }

    #[test]
    fn a_pitch_spec_is_accepted_and_its_order_enforced() {
        assert!(check_spec(&pitch(), 1).is_empty());
        let mut d = pitch();
        d.slides.swap(1, 2);
        let e = check_spec(&d, 1);
        assert_eq!(e.len(), 1, "{e:?}");
        assert!(e[0]["message"].as_str().unwrap().contains("problem"));
    }

    #[test]
    fn a_morph_without_a_shared_object_has_no_target() {
        assert!(check_spec(&morph(), 1).is_empty());
        let mut d = morph();
        d.slides[3].shapes[0].key = "other".into();
        let e = check_spec(&d, 1);
        assert!(e.iter().any(|i| i["path"] == "deck.slides.3.transition"), "{e:?}");
        let mut d = pitch();
        d.slides[2].transition = Some("morph".into());
        assert!(check_spec(&d, 1).iter().any(|i| i["message"].as_str().unwrap().contains("Morph profile")));
    }

    #[test]
    fn inputs_and_shapes_are_bounded() {
        let mut d = pitch();
        d.slides[0].image = Some(MediaIn { input: 3, alt: "x".into() });
        d.slides[2].shapes[0].x = 80;
        let e = check_spec(&d, 1);
        assert!(e.iter().any(|i| i["path"] == "deck.slides.0.image.input"));
        assert!(e.iter().any(|i| i["path"] == "deck.slides.2.shapes.0.w"));
    }

    #[test]
    fn images_are_sniffed_and_bounded() {
        assert_eq!(image_info(&png(640, 480)), Ok(("png", 640, 480)));
        assert!(image_info(&png(9000, 10)).is_err());
        assert!(image_info(b"GIF89a....").is_err());
        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 11, 8, 0, 20, 0, 30, 1, 1, 0x11, 0, 0, 0,
        ];
        assert_eq!(image_info(&jpeg), Ok(("jpeg", 30, 20)));
    }

    #[test]
    fn features_name_morph_structure_only_and_3d_unsupported() {
        let f = features(&morph());
        assert_eq!(f[2]["availability"], "structure_only");
        assert_eq!(f[2]["requested"], true);
        assert_eq!(f[3]["availability"], "unsupported");
        assert_eq!(f[3]["requested"], false);
    }
}
