//! The deterministic image producer (Cowork 23b, ADR-0238 addendum).
//!
//! One pinned PNG or JPEG in, one re-encoded PNG or JPEG out: decoded with `image =0.25.10` under
//! explicit dimension and allocation limits, optionally cropped and then resized (triangle filter),
//! and encoded again. Nothing else is carried over from the source: EXIF, text and colour-profile
//! metadata are not written, and every such loss is stated with the output. An input whose EXIF
//! orientation would rotate it is refused rather than written un-rotated. The producer runs no
//! process, opens no file and reaches no network.
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::imageops::{self, FilterType};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

/// Largest width or height decoded or written by this lane.
pub(in crate::resources) const MAX_DIMENSION: u32 = 8192;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum Format {
    Png,
    Jpeg,
}

impl Format {
    pub(in crate::resources) fn parse(s: &str) -> Option<Self> {
        match s {
            "png" => Some(Self::Png),
            "jpeg" => Some(Self::Jpeg),
            _ => None,
        }
    }
    pub(in crate::resources) fn name(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
        }
    }
    pub(in crate::resources) fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }
    fn image_format(self) -> ImageFormat {
        match self {
            Self::Png => ImageFormat::Png,
            Self::Jpeg => ImageFormat::Jpeg,
        }
    }
}

/// The format named by the bytes' own signature (never by a declared type or file name).
pub(in crate::resources) fn sniff(b: &[u8]) -> Option<Format> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(Format::Png)
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(Format::Jpeg)
    } else {
        None
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) enum Fit {
    /// Exactly the requested width and height.
    Exact,
    /// The largest size with the source's aspect ratio inside the requested box.
    Inside,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) struct Resize {
    pub width: u32,
    pub height: u32,
    pub fit: Fit,
}

/// What to do to every image of the batch: crop first, then resize, then encode.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) struct Steps {
    pub crop: Option<Rect>,
    pub resize: Option<Resize>,
    pub format: Format,
    /// JPEG quality (1..=100); ignored for PNG.
    pub quality: u8,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) struct ImageLimits {
    pub max_input_bytes: usize,
    pub max_pixels: u64,
    pub max_output_bytes: usize,
    pub timeout_seconds: u32,
}

/// Why an image could not be produced; `reason` is the contract's `failure.reason`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::resources) struct Refusal {
    pub reason: &'static str,
    pub detail: String,
}

fn refuse(reason: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal {
        reason,
        detail: detail.into(),
    }
}

/// What the header of a pinned image says, read without decoding its pixels.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::resources) struct Probe {
    pub format: Format,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
    pub sixteen_bit: bool,
    pub color_profile: bool,
    pub exif: bool,
}

fn decoder_limits(l: &ImageLimits) -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    // Room for the decoded pixels at 16-bit RGBA plus the decoder's own buffers.
    limits.max_alloc = Some(l.max_pixels.saturating_mul(8).saturating_add(64 << 20));
    limits
}

fn decode_refusal(e: image::ImageError) -> Refusal {
    match e {
        image::ImageError::Limits(_) => refuse(
            "exceeds_limits",
            format!("The image is larger than this lane decodes (at most {MAX_DIMENSION} pixels a side)."),
        ),
        image::ImageError::Unsupported(u) => refuse("unsupported_input", format!("This image uses a feature that is not supported: {u}.")),
        other => refuse("invalid_image", format!("The image could not be decoded: {other}.")),
    }
}

fn decoder<'a>(bytes: &'a [u8], l: &ImageLimits) -> Result<(Format, impl ImageDecoder + 'a), Refusal> {
    if bytes.len() > l.max_input_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The image is {} bytes, over the {}-byte limit.", bytes.len(), l.max_input_bytes),
        ));
    }
    let format = sniff(bytes).ok_or_else(|| {
        refuse(
            "unsupported_input",
            "Only PNG and JPEG images are processed in this lane; these bytes are neither.",
        )
    })?;
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format.image_format());
    reader.limits(decoder_limits(l));
    Ok((format, reader.into_decoder().map_err(decode_refusal)?))
}

/// Read the image's header: format, dimensions, colour type and metadata, within the limits.
pub(in crate::resources) fn probe(bytes: &[u8], l: &ImageLimits) -> Result<Probe, Refusal> {
    let (format, mut dec) = decoder(bytes, l)?;
    let (width, height) = dec.dimensions();
    if width == 0 || height == 0 {
        return Err(refuse("invalid_image", "The image has no pixels."));
    }
    if u64::from(width) * u64::from(height) > l.max_pixels {
        return Err(refuse(
            "exceeds_limits",
            format!("The image is {width}×{height}, over the {}-pixel decode limit.", l.max_pixels),
        ));
    }
    let orientation = dec.orientation().map_err(decode_refusal)?;
    if orientation != Orientation::NoTransforms {
        return Err(refuse(
            "unsupported_input",
            "The image asks to be rotated or flipped by its EXIF orientation; this lane does not apply orientation, so it is not processed.",
        ));
    }
    let color_profile = dec.icc_profile().map_err(decode_refusal)?.is_some();
    let exif = dec.exif_metadata().map_err(decode_refusal)?.is_some();
    let ct = dec.color_type();
    Ok(Probe {
        format,
        width,
        height,
        has_alpha: ct.has_alpha(),
        sixteen_bit: ct.bytes_per_pixel() > ct.channel_count(),
        color_profile,
        exif,
    })
}

/// The output size of `steps` for a source of `width`×`height`, or why the steps do not apply.
pub(in crate::resources) fn planned(width: u32, height: u32, steps: &Steps, l: &ImageLimits) -> Result<(u32, u32), Refusal> {
    let (mut w, mut h) = (width, height);
    if let Some(c) = steps.crop {
        let inside = u64::from(c.x) + u64::from(c.width) <= u64::from(width)
            && u64::from(c.y) + u64::from(c.height) <= u64::from(height);
        if !inside || c.width == 0 || c.height == 0 {
            return Err(refuse(
                "invalid_crop",
                format!(
                    "The crop {}×{} at ({}, {}) does not fit inside the {width}×{height} image.",
                    c.width, c.height, c.x, c.y
                ),
            ));
        }
        (w, h) = (c.width, c.height);
    }
    if let Some(r) = steps.resize {
        (w, h) = fit(w, h, r);
    }
    if w > MAX_DIMENSION || h > MAX_DIMENSION || u64::from(w) * u64::from(h) > l.max_pixels {
        return Err(refuse(
            "exceeds_limits",
            format!("The output would be {w}×{h}, over this job's limits."),
        ));
    }
    Ok((w, h))
}

/// The resized size: exact, or the source's aspect ratio inside the box (rounded half up).
pub(in crate::resources) fn fit(w: u32, h: u32, r: Resize) -> (u32, u32) {
    match r.fit {
        Fit::Exact => (r.width, r.height),
        Fit::Inside => {
            let (sw, sh, bw, bh) = (u64::from(w), u64::from(h), u64::from(r.width), u64::from(r.height));
            if sw * bh >= sh * bw {
                (r.width, ((sh * bw * 2 + sw) / (2 * sw)).max(1) as u32)
            } else {
                (((sw * bh * 2 + sh) / (2 * sh)).max(1) as u32, r.height)
            }
        }
    }
}

/// What the output loses against its source, stated with the output.
pub(in crate::resources) fn losses(p: &Probe, steps: &Steps) -> Vec<&'static str> {
    let mut out = Vec::new();
    if p.exif {
        out.push("exif_removed");
    }
    if p.color_profile {
        out.push("color_profile_removed");
    }
    if p.sixteen_bit {
        out.push("bit_depth_reduced");
    }
    if p.has_alpha && steps.format == Format::Jpeg {
        out.push("alpha_dropped");
    }
    if steps.resize.is_some() {
        out.push("resampled");
    }
    if steps.format == Format::Jpeg {
        out.push("lossy_compression");
    }
    out
}

#[cfg_attr(test, derive(Debug))]
pub(in crate::resources) struct Produced {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub format: Format,
    pub losses: Vec<&'static str>,
}

/// Produce one output from one pinned image (see the module docs).
pub(in crate::resources) fn produce(source: &[u8], steps: &Steps, l: &ImageLimits) -> Result<Produced, Refusal> {
    let p = probe(source, l)?;
    let (w, h) = planned(p.width, p.height, steps, l)?;
    let (_, dec) = decoder(source, l)?;
    let decoded = DynamicImage::from_decoder(dec).map_err(decode_refusal)?;
    let mut rgba = decoded.to_rgba8();
    drop(decoded);
    if let Some(c) = steps.crop {
        rgba = imageops::crop_imm(&rgba, c.x, c.y, c.width, c.height).to_image();
    }
    if steps.resize.is_some() && (rgba.width(), rgba.height()) != (w, h) {
        rgba = imageops::resize(&rgba, w, h, FilterType::Triangle);
    }
    let keep_alpha = p.has_alpha && steps.format == Format::Png;
    let img = if keep_alpha {
        DynamicImage::ImageRgba8(rgba)
    } else {
        DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(rgba).to_rgb8())
    };
    let mut out = Vec::new();
    let written = match steps.format {
        Format::Png => img.write_with_encoder(PngEncoder::new_with_quality(
            &mut out,
            CompressionType::Default,
            PngFilter::Adaptive,
        )),
        Format::Jpeg => img.write_with_encoder(JpegEncoder::new_with_quality(&mut out, steps.quality.clamp(1, 100))),
    };
    written.map_err(|e| refuse("producer_error", format!("The image could not be encoded: {e}.")))?;
    if out.len() > l.max_output_bytes {
        return Err(refuse(
            "exceeds_limits",
            format!("The output is {} bytes, over the {}-byte limit.", out.len(), l.max_output_bytes),
        ));
    }
    Ok(Produced {
        bytes: out,
        width: w,
        height: h,
        format: steps.format,
        losses: losses(&p, steps),
    })
}

#[cfg(test)]
pub(in crate::resources) mod tests {
    use super::*;
    use image::{ImageEncoder, Rgb, RgbImage, Rgba, RgbaImage};

    pub(in crate::resources) const LIMITS: ImageLimits = ImageLimits {
        max_input_bytes: 5_242_880,
        max_pixels: 16_777_216,
        max_output_bytes: 5_242_880,
        timeout_seconds: 60,
    };

    /// A smooth RGB gradient with a solid block (known pixels for crop and resize checks).
    pub(in crate::resources) fn gradient_png(w: u32, h: u32) -> Vec<u8> {
        let img = RgbImage::from_fn(w, h, |x, y| {
            if x < w / 4 && y < h / 4 {
                Rgb([200, 30, 30])
            } else {
                Rgb([(x * 255 / w.max(1)) as u8, (y * 255 / h.max(1)) as u8, 128])
            }
        });
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgb8)
            .unwrap();
        out
    }

    pub(in crate::resources) fn alpha_png(w: u32, h: u32) -> Vec<u8> {
        let img = RgbaImage::from_fn(w, h, |x, y| Rgba([(x * 6) as u8, (y * 6) as u8, 90, if x < w / 2 { 255 } else { 128 }]));
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgba8)
            .unwrap();
        out
    }

    pub(in crate::resources) fn steps(format: Format) -> Steps {
        Steps {
            crop: None,
            resize: None,
            format,
            quality: 90,
        }
    }

    #[test]
    fn sniffs_signatures_not_names() {
        assert_eq!(sniff(&gradient_png(4, 4)), Some(Format::Png));
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(Format::Jpeg));
        assert_eq!(sniff(b"GIF89a"), None);
        assert_eq!(sniff(b"<svg/>"), None);
    }

    #[test]
    fn crops_then_resizes_deterministically() {
        let src = gradient_png(64, 48);
        let s = Steps {
            crop: Some(Rect { x: 8, y: 4, width: 40, height: 30 }),
            resize: Some(Resize { width: 20, height: 20, fit: Fit::Inside }),
            ..steps(Format::Png)
        };
        let a = produce(&src, &s, &LIMITS).unwrap();
        let b = produce(&src, &s, &LIMITS).unwrap();
        assert_eq!((a.width, a.height), (20, 15));
        assert_eq!(a.bytes, b.bytes, "the same input and steps give the same bytes");
        assert_eq!(a.losses, vec!["resampled"]);
        assert_eq!(sniff(&a.bytes), Some(Format::Png));
    }

    #[test]
    fn states_alpha_and_lossy_losses_for_jpeg() {
        let out = produce(&alpha_png(20, 10), &steps(Format::Jpeg), &LIMITS).unwrap();
        assert_eq!(out.losses, vec!["alpha_dropped", "lossy_compression"]);
        assert_eq!(sniff(&out.bytes), Some(Format::Jpeg));
    }

    #[test]
    fn fits_inside_the_box() {
        let r = |w, h| Resize { width: w, height: h, fit: Fit::Inside };
        assert_eq!(fit(400, 300, r(100, 100)), (100, 75));
        assert_eq!(fit(300, 400, r(100, 100)), (75, 100));
        assert_eq!(fit(1000, 1, r(10, 10)), (10, 1));
        assert_eq!(fit(3, 2, r(30, 30)), (30, 20));
    }

    #[test]
    fn refuses_crops_outside_and_oversized_or_foreign_input() {
        let s = Steps { crop: Some(Rect { x: 60, y: 0, width: 10, height: 10 }), ..steps(Format::Png) };
        assert_eq!(produce(&gradient_png(64, 48), &s, &LIMITS).unwrap_err().reason, "invalid_crop");
        let small = ImageLimits { max_pixels: 100, ..LIMITS };
        assert_eq!(probe(&gradient_png(64, 48), &small).unwrap_err().reason, "exceeds_limits");
        assert_eq!(probe(b"GIF89a....", &LIMITS).unwrap_err().reason, "unsupported_input");
        let mut broken = gradient_png(16, 16);
        broken.truncate(40);
        assert!(produce(&broken, &steps(Format::Png), &LIMITS).is_err());
    }

    #[test]
    fn refuses_a_header_declaring_a_huge_image() {
        assert_eq!(probe(&huge_header(), &LIMITS).unwrap_err().reason, "exceeds_limits");
    }

    /// A PNG whose header declares 9000×9000 pixels with almost no data (a decompression bomb shape).
    pub(in crate::resources) fn huge_header() -> Vec<u8> {
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = b"IHDR".to_vec();
        ihdr.extend_from_slice(&9000u32.to_be_bytes());
        ihdr.extend_from_slice(&9000u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        png.extend_from_slice(&13u32.to_be_bytes());
        let crc = crc32(&ihdr);
        png.extend_from_slice(&ihdr);
        png.extend_from_slice(&crc.to_be_bytes());
        png.extend_from_slice(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82]);
        png
    }

    fn crc32(b: &[u8]) -> u32 {
        let mut c = 0xFFFF_FFFFu32;
        for &x in b {
            c ^= u32::from(x);
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
        }
        !c
    }
}
