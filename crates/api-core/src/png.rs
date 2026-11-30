//! Decode Chromium's 8-bit non-interlaced screenshots and compare them for design review.
use flate2::{Decompress, FlushDecompress, Status};

pub struct Image {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

struct Header {
    width: u32,
    height: u32,
    channels: usize,
}

fn uint(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes[..4].try_into().expect("validated chunk length"))
}

fn header(data: &[u8]) -> Result<Header, String> {
    if data.len() != 13 {
        return Err("bad IHDR length".into());
    }
    let (width, height) = (uint(data), uint(&data[4..]));
    if data[8] != 8 {
        return Err(format!("bit depth {} (only 8 is supported)", data[8]));
    }
    let channels = match data[9] {
        2 => 3,
        6 => 4,
        other => {
            return Err(format!(
                "colour type {other} (only RGB and RGBA are supported)"
            ));
        }
    };
    if data[10] != 0 || data[11] != 0 {
        return Err("unknown compression or filter".into());
    }
    if data[12] != 0 {
        return Err("interlaced images are not supported".into());
    }
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 20_000_000 {
        return Err(format!("dimensions {width}x{height} out of range"));
    }
    Ok(Header {
        width,
        height,
        channels,
    })
}

fn paeth(left: u8, above: u8, diagonal: u8) -> u8 {
    let (a, b, c) = (i32::from(left), i32::from(above), i32::from(diagonal));
    let p = a + b - c;
    let (pa, pb, pc) = ((p - a).abs(), (p - b).abs(), (p - c).abs());
    if pa <= pb && pa <= pc {
        left
    } else if pb <= pc {
        above
    } else {
        diagonal
    }
}

fn pixels(head: Header, data: &[u8]) -> Result<Image, String> {
    let Header {
        width,
        height,
        channels,
    } = head;
    let stride = width as usize * channels;
    let expected = (stride + 1) * height as usize;
    let mut raw = vec![0; expected + 1];
    let mut inflater = Decompress::new(true);
    if !matches!(
        inflater.decompress(data, &mut raw, FlushDecompress::Finish),
        Ok(Status::StreamEnd)
    ) {
        return Err("image data does not inflate to the declared size".into());
    }
    if inflater.total_out() != expected as u64 {
        return Err("image data size does not match the header".into());
    }
    let mut previous = vec![0; stride];
    let mut rgba = Vec::with_capacity(width as usize * height as usize * 4);
    for line in raw[..expected].chunks_exact_mut(stride + 1) {
        let (filter, row) = line.split_first_mut().expect("non-empty row");
        if *filter > 4 {
            return Err(format!("unknown row filter {filter}"));
        }
        for i in 0..stride {
            let left = if i >= channels { row[i - channels] } else { 0 };
            let prediction = match *filter {
                0 => 0,
                1 => left,
                2 => previous[i],
                3 => left.midpoint(previous[i]),
                4 => paeth(
                    left,
                    previous[i],
                    if i >= channels {
                        previous[i - channels]
                    } else {
                        0
                    },
                ),
                _ => unreachable!(),
            };
            row[i] = row[i].wrapping_add(prediction);
        }
        if channels == 4 {
            rgba.extend_from_slice(row);
        } else {
            for rgb in row.as_chunks::<3>().0 {
                rgba.extend_from_slice(rgb);
                rgba.push(255);
            }
        }
        previous.copy_from_slice(row);
    }
    Ok(Image {
        width,
        height,
        rgba,
    })
}

pub fn decode(buf: &[u8]) -> Result<Image, String> {
    let mut buf = buf
        .strip_prefix(b"\x89PNG\r\n\x1a\n")
        .ok_or("missing PNG signature")?;
    let mut head = None;
    let mut compressed = Vec::new();
    let mut saw_data = false;
    while buf.len() >= 12 {
        let len = uint(buf) as usize;
        let kind = &buf[4..8];
        let kind_name = || kind.iter().copied().map(char::from).collect::<String>();
        if len > buf.len() - 12 {
            return Err(format!("truncated {} chunk", kind_name()));
        }
        let data = &buf[8..8 + len];
        if crc32fast::hash(&buf[4..8 + len]) != uint(&buf[8 + len..]) {
            return Err(format!("bad CRC in {} chunk", kind_name()));
        }
        if head.is_none() && kind != b"IHDR" {
            return Err("IHDR must be the first chunk".into());
        }
        match kind {
            b"IHDR" if head.is_some() => return Err("more than one IHDR chunk".into()),
            b"IHDR" => head = Some(header(data)?),
            b"IDAT" => {
                saw_data = true;
                compressed.extend_from_slice(data);
            }
            b"IEND" if saw_data => return pixels(head.expect("IHDR precedes IDAT"), &compressed),
            b"IEND" => break,
            _ => {}
        }
        buf = &buf[12 + len..];
    }
    Err("missing IHDR, IDAT or IEND".into())
}

pub struct Difference {
    pub differing_pixels: u32,
    pub total_pixels: u32,
}

pub fn compare(a: &Image, b: &Image, tolerance: f64) -> Difference {
    let width = a.width.min(b.width);
    let height = a.height.min(b.height);
    let total_pixels = (a.width * a.height).max(b.width * b.height);
    let mut differing_pixels = total_pixels - width * height;
    for (left, right) in a
        .rgba
        .chunks_exact(a.width as usize * 4)
        .zip(b.rgba.chunks_exact(b.width as usize * 4))
    {
        for (x, y) in left.as_chunks::<4>().0.iter().zip(right.as_chunks::<4>().0) {
            if x.iter()
                .zip(y)
                .any(|(&x, &y)| f64::from(x.abs_diff(y)) > tolerance)
            {
                differing_pixels += 1;
            }
        }
    }
    Difference {
        differing_pixels,
        total_pixels,
    }
}
