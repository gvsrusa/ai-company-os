//! What staged bytes actually are: the media type from their signature, image dimensions from
//! the header, and audio duration where the container states it (WAV, Ogg). Nothing is decoded
//! beyond the headers; a format that does not state a duration reports none.

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Sniffed {
    pub mime: &'static str,
    pub modality: &'static str,
    pub dimensions: Option<(u32, u32)>,
    pub duration_ms: Option<u64>,
}

fn be16(b: &[u8], at: usize) -> Option<u32> {
    Some(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?) as u32)
}
fn le16(b: &[u8], at: usize) -> Option<u32> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?) as u32)
}
fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}
fn le32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}
fn le24(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at + 3)?;
    Some(s[0] as u32 | (s[1] as u32) << 8 | (s[2] as u32) << 16)
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    (b.get(12..16)? == b"IHDR").then_some(())?;
    Some((be32(b, 16)?, be32(b, 20)?))
}

fn gif(b: &[u8]) -> Option<(u32, u32)> {
    Some((le16(b, 6)?, le16(b, 8)?))
}

/// The first start-of-frame marker's height and width.
fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2;
    while i + 9 < b.len() {
        if b[i] != 0xff {
            return None;
        }
        let marker = b[i + 1];
        if marker == 0xff {
            i += 1;
            continue;
        }
        if matches!(marker, 0xd8 | 0x01 | 0xd0..=0xd7) {
            i += 2;
            continue;
        }
        let len = be16(b, i + 2)? as usize;
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            return Some((be16(b, i + 7)?, be16(b, i + 5)?));
        }
        i += 2 + len;
    }
    None
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    match b.get(12..16)? {
        b"VP8 " => Some((le16(b, 26)? & 0x3fff, le16(b, 28)? & 0x3fff)),
        b"VP8L" => {
            let v = le32(b, 21)?;
            Some(((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1))
        }
        b"VP8X" => Some((le24(b, 24)? + 1, le24(b, 27)? + 1)),
        _ => None,
    }
}

/// WAV: data bytes over the fmt chunk's byte rate.
fn wav_duration(b: &[u8]) -> Option<u64> {
    let mut i = 12;
    let mut rate = None;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = le32(b, i + 4)? as usize;
        if id == b"fmt " {
            rate = Some(le32(b, i + 16)? as u64);
        } else if id == b"data" {
            let rate = rate.filter(|r| *r > 0)?;
            let len = len.min(b.len().saturating_sub(i + 8)) as u64;
            return Some(len * 1000 / rate);
        }
        i += 8 + len + (len & 1);
    }
    None
}

/// Ogg: the last page's granule position over the stream's rate (Opus: 48 kHz less pre-skip;
/// Vorbis: the identification header's rate).
fn ogg_duration(b: &[u8]) -> Option<u64> {
    let (rate, skip) = if let Some(p) = find(b, b"OpusHead") {
        (48_000u64, le16(b, p + 10)? as u64)
    } else if let Some(p) = find(b, b"\x01vorbis") {
        (le32(b, p + 12)? as u64, 0)
    } else {
        return None;
    };
    let last = rfind(b, b"OggS")?;
    let granule = u64::from_le_bytes(b.get(last + 6..last + 14)?.try_into().ok()?);
    (rate > 0 && granule != u64::MAX).then(|| granule.saturating_sub(skip) * 1000 / rate)
}

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).position(|w| w == n)
}
fn rfind(h: &[u8], n: &[u8]) -> Option<usize> {
    h.windows(n.len()).rposition(|w| w == n)
}

/// The media type the bytes are, with what their header states; `None` for anything else
/// (including an image whose header states no size).
pub(super) fn sniff(b: &[u8]) -> Option<Sniffed> {
    let image = |mime, dims: Option<(u32, u32)>| {
        let dims = dims.filter(|(w, h)| *w > 0 && *h > 0)?;
        Some(Sniffed {
            mime,
            modality: "image",
            dimensions: Some(dims),
            duration_ms: None,
        })
    };
    let audio = |mime, duration_ms| {
        Some(Sniffed {
            mime,
            modality: "audio",
            dimensions: None,
            duration_ms,
        })
    };
    if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        image("image/png", png(b))
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        image("image/jpeg", jpeg(b))
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        image("image/gif", gif(b))
    } else if b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        image("image/webp", webp(b))
    } else if b.len() >= 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        audio("audio/wav", wav_duration(b))
    } else if b.starts_with(b"OggS") {
        audio("audio/ogg", ogg_duration(b))
    } else if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        // EBML: only the WebM document type (MediaRecorder's output) is accepted.
        let head = &b[..b.len().min(64)];
        find(head, b"webm").and_then(|_| audio("audio/webm", None))
    } else if b.starts_with(b"ID3") || (b.len() > 2 && b[0] == 0xff && b[1] & 0xe0 == 0xe0) {
        audio("audio/mpeg", None)
    } else if b.len() >= 12 && &b[4..8] == b"ftyp" && matches!(&b[8..11], b"M4A" | b"mp4" | b"iso")
    {
        audio("audio/mp4", None)
    } else {
        None
    }
}

/// The type a browser declared, mapped to the sniffed family it must match (`audio/x-wav`,
/// `audio/wave`, `audio/mp3` and `audio/x-m4a` are common aliases).
pub(super) fn declared_matches(declared: &str, sniffed: &str) -> bool {
    let essence = declared
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let canonical = match essence.as_str() {
        "audio/x-wav" | "audio/wave" | "audio/vnd.wave" => "audio/wav",
        "audio/mp3" => "audio/mpeg",
        "audio/x-m4a" | "audio/m4a" => "audio/mp4",
        "image/jpg" => "image/jpeg",
        e => e,
    };
    canonical == sniffed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_of(w: u32, h: u32) -> Vec<u8> {
        let mut b = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        b
    }

    fn wav_of(seconds: u32) -> Vec<u8> {
        let rate = 8000u32;
        let data = rate * 2 * seconds;
        let mut b = b"RIFF".to_vec();
        b.extend_from_slice(&(36 + data).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data.to_le_bytes());
        b.extend(std::iter::repeat_n(0u8, data as usize));
        b
    }

    #[test]
    fn images_report_their_dimensions() {
        let s = sniff(&png_of(640, 480)).unwrap();
        assert_eq!(s.mime, "image/png");
        assert_eq!(s.dimensions, Some((640, 480)));
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[10, 0, 20, 0, 0, 0, 0]);
        assert_eq!(sniff(&gif).unwrap().dimensions, Some((10, 20)));
        // A JPEG with an APP0 segment, then SOF0 (height 3, width 4).
        let jpg = [
            0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 3, 0, 4, 1, 0, 0, 0,
        ];
        assert_eq!(sniff(&jpg).unwrap().dimensions, Some((4, 3)));
        // No stated size is not an image we accept.
        assert!(sniff(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]).is_none());
    }

    #[test]
    fn audio_reports_a_measured_duration_or_none() {
        let s = sniff(&wav_of(2)).unwrap();
        assert_eq!(
            (s.mime, s.modality, s.duration_ms),
            ("audio/wav", "audio", Some(2000))
        );
        let mut webm = vec![0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84];
        webm.extend_from_slice(b"webm");
        assert_eq!(sniff(&webm).unwrap().duration_ms, None);
        let mut mkv = vec![0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88];
        mkv.extend_from_slice(b"matroska");
        assert!(sniff(&mkv).is_none());
        assert!(sniff(b"hello, not media").is_none());
    }

    #[test]
    fn declared_types_match_their_family_only() {
        assert!(declared_matches("audio/webm;codecs=opus", "audio/webm"));
        assert!(declared_matches("audio/x-wav", "audio/wav"));
        assert!(declared_matches("IMAGE/PNG", "image/png"));
        assert!(!declared_matches("image/png", "image/jpeg"));
        assert!(!declared_matches("audio/ogg", "audio/webm"));
    }
}
