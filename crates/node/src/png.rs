use aicos_api_core::png;
use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;

#[napi(object)]
pub struct Screenshot {
    pub width: u32,
    pub height: u32,
    pub rgba: Buffer,
}

#[napi]
pub fn decode_screenshot(bytes: Buffer) -> Result<Screenshot> {
    let image = png::decode(&bytes).map_err(Error::from_reason)?;
    Ok(Screenshot {
        width: image.width,
        height: image.height,
        rgba: image.rgba.into(),
    })
}

#[napi(object)]
pub struct PixelDiff {
    pub differing_pixels: u32,
    pub total_pixels: u32,
    pub deviation: f64,
}

#[napi]
pub fn compare_screenshots(left: Buffer, right: Buffer, tolerance: f64) -> Result<PixelDiff> {
    let left = png::decode(&left).map_err(Error::from_reason)?;
    let right = png::decode(&right).map_err(Error::from_reason)?;
    let diff = png::compare(&left, &right, tolerance);
    Ok(PixelDiff {
        differing_pixels: diff.differing_pixels,
        total_pixels: diff.total_pixels,
        deviation: f64::from(diff.differing_pixels) / f64::from(diff.total_pixels),
    })
}
