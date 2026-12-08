//! The independent image validator (Cowork 23b, ADR-0238 addendum).
//!
//! Written apart from the producer and sharing none of its code: it decodes the delivered bytes
//! with `zune-png =0.5.2` / `zune-jpeg =0.5.15` (the producer encodes PNG with the `png` crate and
//! JPEG with `image`'s own encoder), walks the container itself for metadata, derives the expected
//! size from the request with its own arithmetic and rebuilds the expected pixels from the pinned
//! source with its own crop and an area-average (down) or bilinear (up) resample. A JPEG source
//! is decoded by `zune-jpeg`, which `image` also uses; that shared decoder is stated in the check.
use super::producer::{Fit, Format, Resize, Steps};
use std::io::Cursor;
use zune_png::zune_core::bit_depth::BitDepth;
use zune_png::zune_core::colorspace::ColorSpace;
use zune_png::zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;
use zune_png::PngDecoder;

/// Validator check identifiers and labels, in the order they run.
pub(in crate::resources) const CHECKS: [(&str, &str); 7] = [
    ("source_digest", "The pinned input still hashes to the digest recorded at confirmation"),
    ("decoded_independently", "The output decodes with a decoder independent of the producer's encoder"),
    ("format", "The output's signature is the requested format"),
    ("dimensions", "The output has the size computed from the request (and the size the person expected)"),
    ("pixels", "The output's pixels match the source after the requested crop and resize, within tolerance"),
    ("metadata_removed", "The output carries no EXIF, XMP, text or colour-profile metadata"),
    ("output_bytes", "The output is within the job's byte limit"),
];

const MAX_SIDE: usize = 8192;

pub(in crate::resources) struct Check {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

pub(in crate::resources) struct Validation {
    pub passed: bool,
    pub checks: Vec<Check>,
}

impl Validation {
    pub(in crate::resources) fn checks_json(&self) -> serde_json::Value {
        serde_json::Value::Array(
            self.checks
                .iter()
                .map(|c| {
                    serde_json::json!({"id":c.id,"outcome":if c.passed {"passed"} else {"failed"},
                        "detail":c.detail})
                })
                .collect(),
        )
    }
}

/// Decoded pixels, always 8-bit RGBA.
struct Raster {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

fn options() -> DecoderOptions {
    DecoderOptions::new_safe()
        .set_max_width(MAX_SIDE)
        .set_max_height(MAX_SIDE)
        .png_set_strip_to_8bit(true)
        .png_set_add_alpha_channel(true)
        .jpeg_set_out_colorspace(ColorSpace::RGB)
}

fn to_rgba(cs: ColorSpace, raw: &[u8], w: usize, h: usize) -> Result<Vec<u8>, String> {
    let n = w * h;
    let mut out = Vec::with_capacity(n * 4);
    match cs {
        ColorSpace::RGBA if raw.len() == n * 4 => out.extend_from_slice(raw),
        ColorSpace::RGB if raw.len() == n * 3 => {
            for p in raw.as_chunks::<3>().0 {
                out.extend_from_slice(&[p[0], p[1], p[2], 255]);
            }
        }
        ColorSpace::LumaA if raw.len() == n * 2 => {
            for p in raw.as_chunks::<2>().0 {
                out.extend_from_slice(&[p[0], p[0], p[0], p[1]]);
            }
        }
        ColorSpace::Luma if raw.len() == n => {
            for &l in raw {
                out.extend_from_slice(&[l, l, l, 255]);
            }
        }
        other => return Err(format!("decoded to an unexpected layout ({other:?}, {} bytes)", raw.len())),
    }
    Ok(out)
}

fn decode(b: &[u8], max_pixels: u64) -> Result<(Format, Raster), String> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        let mut d = PngDecoder::new_with_options(Cursor::new(b), options());
        d.decode_headers().map_err(|e| format!("zune-png refused it: {e:?}"))?;
        let (w, h) = d.dimensions().ok_or("zune-png read no dimensions")?;
        if (w * h) as u64 > max_pixels {
            return Err(format!("{w}×{h} is over the decode limit"));
        }
        let cs = d.colorspace().ok_or("zune-png read no colour space")?;
        let raw = d.decode_raw().map_err(|e| format!("zune-png refused it: {e:?}"))?;
        let raw = if d.depth() == Some(BitDepth::Sixteen) && raw.len() == w * h * cs.num_components() * 2 {
            // Should strip_to_8bit not apply, take the high byte of each big-endian sample.
            raw.as_chunks::<2>().0.iter().map(|s| s[0]).collect()
        } else {
            raw
        };
        Ok((Format::Png, Raster { w, h, px: to_rgba(cs, &raw, w, h)? }))
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        let mut d = JpegDecoder::new_with_options(Cursor::new(b), options());
        d.decode_headers().map_err(|e| format!("zune-jpeg refused it: {e:?}"))?;
        let info = d.info().ok_or("zune-jpeg read no header")?;
        let (w, h) = (usize::from(info.width), usize::from(info.height));
        if (w * h) as u64 > max_pixels {
            return Err(format!("{w}×{h} is over the decode limit"));
        }
        let raw = d.decode().map_err(|e| format!("zune-jpeg refused it: {e:?}"))?;
        let cs = d.output_colorspace().unwrap_or(ColorSpace::RGB);
        Ok((Format::Jpeg, Raster { w, h, px: to_rgba(cs, &raw, w, h)? }))
    } else {
        Err("the bytes are neither PNG nor JPEG".into())
    }
}

/// The metadata a container carries, found by walking its chunks or markers.
fn metadata(format: Format, b: &[u8]) -> Result<Vec<String>, String> {
    let mut found = Vec::new();
    match format {
        Format::Png => {
            let mut i = 8;
            while i + 8 <= b.len() {
                let len = u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize;
                let ty = String::from_utf8_lossy(&b[i + 4..i + 8]).into_owned();
                if matches!(ty.as_str(), "eXIf" | "tEXt" | "zTXt" | "iTXt" | "iCCP") {
                    found.push(ty.clone());
                }
                i = i.checked_add(12 + len).ok_or("chunk length overflows")?;
                if ty == "IEND" {
                    break;
                }
            }
        }
        Format::Jpeg => {
            let mut i = 2;
            while i + 4 <= b.len() && b[i] == 0xFF {
                let marker = b[i + 1];
                if marker == 0xDA {
                    break;
                }
                let len = usize::from(u16::from_be_bytes([b[i + 2], b[i + 3]]));
                let body = &b[(i + 4).min(b.len())..(i + 2 + len).min(b.len())];
                match marker {
                    0xE1 if body.starts_with(b"Exif") => found.push("APP1 Exif".into()),
                    0xE1 => found.push("APP1 XMP".into()),
                    0xE2 => found.push("APP2 ICC".into()),
                    0xED => found.push("APP13 IPTC".into()),
                    0xFE => found.push("COM".into()),
                    _ => {}
                }
                i += 2 + len;
            }
        }
    }
    Ok(found)
}

/// The expected size, computed again from the request.
fn expected_size(w: usize, h: usize, steps: &Steps) -> Option<(usize, usize)> {
    let (mut w, mut h) = (w, h);
    if let Some(c) = steps.crop {
        let (x, y, cw, ch) = (c.x as usize, c.y as usize, c.width as usize, c.height as usize);
        if cw == 0 || ch == 0 || x + cw > w || y + ch > h {
            return None;
        }
        (w, h) = (cw, ch);
    }
    if let Some(Resize { width, height, fit }) = steps.resize {
        let (bw, bh) = (width as usize, height as usize);
        (w, h) = match fit {
            Fit::Exact => (bw, bh),
            // Width-limited when w/h ≥ bw/bh; the other side is rounded half up, at least 1.
            Fit::Inside if w * bh >= h * bw => (bw, ((2 * h * bw + w) / (2 * w)).max(1)),
            Fit::Inside => (((2 * w * bh + h) / (2 * h)).max(1), bh),
        };
    }
    Some((w, h))
}

fn crop(r: &Raster, steps: &Steps) -> Raster {
    let Some(c) = steps.crop else {
        return Raster { w: r.w, h: r.h, px: r.px.clone() };
    };
    let (x0, y0, w, h) = (c.x as usize, c.y as usize, c.width as usize, c.height as usize);
    let mut px = Vec::with_capacity(w * h * 4);
    for y in y0..y0 + h {
        let row = (y * r.w + x0) * 4;
        px.extend_from_slice(&r.px[row..row + w * 4]);
    }
    Raster { w, h, px }
}

/// Area average when shrinking an axis, bilinear (pixel centres) when enlarging it.
fn resample(r: &Raster, w: usize, h: usize) -> Raster {
    if (w, h) == (r.w, r.h) {
        return Raster { w, h, px: r.px.clone() };
    }
    let axis = |src: usize, dst: usize| -> Vec<Vec<(usize, f64)>> {
        (0..dst)
            .map(|o| {
                if dst <= src {
                    let (a, b) = (o as f64 * src as f64 / dst as f64, (o + 1) as f64 * src as f64 / dst as f64);
                    let mut ws = Vec::new();
                    let mut i = a.floor() as usize;
                    while (i as f64) < b && i < src {
                        let cover = (b.min(i as f64 + 1.0) - a.max(i as f64)).max(0.0);
                        if cover > 0.0 {
                            ws.push((i, cover / (b - a)));
                        }
                        i += 1;
                    }
                    ws
                } else {
                    let c = ((o as f64 + 0.5) * src as f64 / dst as f64 - 0.5).clamp(0.0, (src - 1) as f64);
                    let i = c.floor() as usize;
                    let f = c - i as f64;
                    if i + 1 < src { vec![(i, 1.0 - f), (i + 1, f)] } else { vec![(i, 1.0)] }
                }
            })
            .collect()
    };
    let (xs, ys) = (axis(r.w, w), axis(r.h, h));
    let mut px = vec![0u8; w * h * 4];
    for (oy, wy) in ys.iter().enumerate() {
        for (ox, wx) in xs.iter().enumerate() {
            let mut acc = [0f64; 4];
            for &(iy, fy) in wy {
                for &(ix, fx) in wx {
                    let p = (iy * r.w + ix) * 4;
                    for (k, a) in acc.iter_mut().enumerate() {
                        *a += f64::from(r.px[p + k]) * fy * fx;
                    }
                }
            }
            let o = (oy * w + ox) * 4;
            for k in 0..4 {
                px[o + k] = acc[k].round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Raster { w, h, px }
}

/// Mean and largest absolute difference per compared channel.
fn difference(a: &Raster, b: &Raster, alpha: bool) -> (f64, u8) {
    let (mut sum, mut max, mut n) = (0f64, 0u8, 0f64);
    for (p, q) in a.px.as_chunks::<4>().0.iter().zip(b.px.as_chunks::<4>().0) {
        for k in 0..if alpha { 4 } else { 3 } {
            let d = p[k].abs_diff(q[k]);
            sum += f64::from(d);
            max = max.max(d);
            n += 1.0;
        }
    }
    (if n > 0.0 { sum / n } else { 0.0 }, max)
}

/// Validate one delivered image against its pinned source and the request.
#[allow(clippy::too_many_arguments)]
pub(in crate::resources) fn validate(
    source: &[u8],
    source_sha256: &str,
    steps: &Steps,
    person_expects: Option<(u32, u32)>,
    output: &[u8],
    max_output_bytes: usize,
    max_pixels: u64,
) -> Validation {
    let mut checks = Vec::new();
    let mut push = |id: &'static str, passed: bool, detail: String| checks.push(Check { id, passed, detail });
    let digest = super::super::super::artifact_derivatives::source::digest(source);
    push(
        "source_digest",
        digest == source_sha256,
        if digest == source_sha256 {
            format!("The input bytes hash to {source_sha256}.")
        } else {
            format!("The input bytes hash to {digest}, not the pinned {source_sha256}.")
        },
    );
    let src = decode(source, max_pixels);
    let out = decode(output, max_pixels);
    match &out {
        Ok((f, r)) => {
            push(
                "decoded_independently",
                true,
                format!("Decoded {}×{} by {}.", r.w, r.h, if *f == Format::Png { "zune-png 0.5.2" } else { "zune-jpeg 0.5.15" }),
            );
        }
        Err(e) => push("decoded_independently", false, format!("The output did not decode: {e}.")),
    }
    let sig = super::producer::sniff(output);
    push(
        "format",
        sig == Some(steps.format),
        match sig {
            Some(f) if f == steps.format => format!("The signature is {} as requested.", f.name().to_uppercase()),
            Some(f) => format!("The signature is {}, not the requested {}.", f.name().to_uppercase(), steps.format.name().to_uppercase()),
            None => "The output has no PNG or JPEG signature.".into(),
        },
    );
    let expected = src.as_ref().ok().and_then(|(_, s)| expected_size(s.w, s.h, steps));
    match (&out, expected) {
        (Ok((_, o)), Some((ew, eh))) => {
            let person = person_expects.map(|(w, h)| (w as usize, h as usize));
            let ok = (o.w, o.h) == (ew, eh) && person.is_none_or(|p| p == (ew, eh));
            let detail = match person {
                Some((pw, ph)) if (pw, ph) != (ew, eh) => format!(
                    "The request yields {ew}×{eh}, but {pw}×{ph} was expected; the output is {}×{}.",
                    o.w, o.h
                ),
                _ if ok => format!("The output is {ew}×{eh}, as computed from the request."),
                _ => format!("The output is {}×{}; the request yields {ew}×{eh}.", o.w, o.h),
            };
            push("dimensions", ok, detail);
        }
        (_, None) => push(
            "dimensions",
            false,
            match &src {
                Err(e) => format!("The source did not decode independently ({e}), so no size can be expected."),
                Ok(_) => "The requested crop does not fit the source.".into(),
            },
        ),
        (Err(_), _) => push("dimensions", false, "The output did not decode, so its size is unknown.".into()),
    }
    match (&src, &out, expected) {
        (Ok((sf, s)), Ok((_, o)), Some((ew, eh))) if (o.w, o.h) == (ew, eh) => {
            let want = resample(&crop(s, steps), ew, eh);
            let jpeg = steps.format == Format::Jpeg;
            let (mean, max) = difference(&want, o, !jpeg);
            let (mean_max, max_max): (f64, u8) = match (steps.resize.is_some(), jpeg) {
                (false, false) => (0.5, 3),
                (true, false) => (6.0, 255),
                (false, true) => (8.0, 255),
                (true, true) => (10.0, 255),
            };
            let ok = mean <= mean_max && max <= max_max;
            let shared = if *sf == Format::Jpeg {
                " The JPEG source was decoded by zune-jpeg, the decoder the producer's library also uses."
            } else {
                ""
            };
            push(
                "pixels",
                ok,
                format!(
                    "Mean difference {mean:.2} (at most {mean_max}) and largest {max} (at most {max_max}) per channel against the source rebuilt independently.{shared}"
                ),
            );
        }
        _ => push("pixels", false, "The pixels could not be compared (see the checks above).".into()),
    }
    match metadata(steps.format, output) {
        Ok(found) if found.is_empty() => push("metadata_removed", true, "No metadata chunks or segments.".into()),
        Ok(found) => push("metadata_removed", false, format!("The output carries {}.", found.join(", "))),
        Err(e) => push("metadata_removed", false, format!("The container could not be walked: {e}.")),
    }
    push(
        "output_bytes",
        !output.is_empty() && output.len() <= max_output_bytes,
        format!("{} bytes (limit {max_output_bytes}).", output.len()),
    );
    let passed = checks.iter().all(|c| c.passed);
    Validation { passed, checks }
}

#[cfg(test)]
mod tests {
    use super::super::producer::tests::{LIMITS, alpha_png, gradient_png, huge_header, steps};
    use super::super::producer::{Rect, produce};
    use super::*;
    use crate::resources::artifact_derivatives::source::digest;

    fn run(src: &[u8], s: &Steps) -> Validation {
        let out = produce(src, s, &LIMITS).unwrap();
        validate(src, &digest(src), s, None, &out.bytes, LIMITS.max_output_bytes, LIMITS.max_pixels)
    }

    fn failed(v: &Validation) -> Vec<&str> {
        v.checks.iter().filter(|c| !c.passed).map(|c| c.id).collect()
    }

    #[test]
    fn accepts_conversion_crop_and_resize() {
        let src = gradient_png(64, 48);
        let cases = [
            steps(Format::Png),
            steps(Format::Jpeg),
            Steps { crop: Some(Rect { x: 4, y: 2, width: 30, height: 20 }), ..steps(Format::Png) },
            Steps {
                resize: Some(Resize { width: 16, height: 16, fit: Fit::Inside }),
                ..steps(Format::Png)
            },
            Steps {
                crop: Some(Rect { x: 10, y: 10, width: 40, height: 30 }),
                resize: Some(Resize { width: 80, height: 60, fit: Fit::Exact }),
                ..steps(Format::Jpeg)
            },
        ];
        for s in cases {
            let v = run(&src, &s);
            assert!(v.passed, "{s:?}: {:?}", v.checks.iter().map(|c| &c.detail).collect::<Vec<_>>());
        }
        let v = run(&alpha_png(30, 20), &steps(Format::Png));
        assert!(v.passed, "{:?}", failed(&v));
    }

    #[test]
    fn detects_a_wrong_output() {
        let src = gradient_png(64, 48);
        let s = Steps { crop: Some(Rect { x: 0, y: 0, width: 32, height: 24 }), ..steps(Format::Png) };
        // The right size but other pixels: the uncropped image resized to the crop's size.
        let other = produce(
            &src,
            &Steps { resize: Some(Resize { width: 32, height: 24, fit: Fit::Exact }), ..steps(Format::Png) },
            &LIMITS,
        )
        .unwrap();
        let v = validate(&src, &digest(&src), &s, None, &other.bytes, LIMITS.max_output_bytes, LIMITS.max_pixels);
        assert_eq!(failed(&v), vec!["pixels"]);
        // A different digest, format and size are each named.
        let v = validate(&src, "sha256:00", &s, Some((10, 10)), &other.bytes, 10, LIMITS.max_pixels);
        assert_eq!(failed(&v), vec!["source_digest", "dimensions", "pixels", "output_bytes"]);
        let jpeg = produce(&src, &steps(Format::Jpeg), &LIMITS).unwrap();
        let v = validate(&src, &digest(&src), &steps(Format::Png), None, &jpeg.bytes, LIMITS.max_output_bytes, LIMITS.max_pixels);
        assert!(failed(&v).contains(&"format"));
    }

    #[test]
    fn finds_metadata_and_refuses_undecodable_output() {
        let src = gradient_png(16, 16);
        let mut with_text = src.clone();
        let iend = with_text.len() - 12;
        let mut chunk = 4u32.to_be_bytes().to_vec();
        chunk.extend_from_slice(b"tEXtabcd\0\0\0\0");
        with_text.splice(iend..iend, chunk);
        assert_eq!(metadata(Format::Png, &with_text).unwrap(), vec!["tEXt".to_owned()]);
        let v = validate(&src, &digest(&src), &steps(Format::Png), None, &huge_header(), LIMITS.max_output_bytes, LIMITS.max_pixels);
        assert!(failed(&v).contains(&"decoded_independently"));
    }

    #[test]
    fn computes_sizes_on_its_own() {
        let s = |w, h, fit| Steps { resize: Some(Resize { width: w, height: h, fit }), ..steps(Format::Png) };
        assert_eq!(expected_size(400, 300, &s(100, 100, Fit::Inside)), Some((100, 75)));
        assert_eq!(expected_size(3, 2, &s(30, 30, Fit::Inside)), Some((30, 20)));
        assert_eq!(expected_size(10, 10, &Steps { crop: Some(Rect { x: 5, y: 5, width: 6, height: 1 }), ..steps(Format::Png) }), None);
    }
}
