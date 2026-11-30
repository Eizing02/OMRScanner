//! Fast QR decoding via `rqrr` for ScanSob SAS2 set tokens, including
//! 180° upside-down orientation detection and in-place sheet rotation.

use std::f64::consts::PI;

use crate::warp::rotate_rgba_180_in_place;

#[derive(Debug, Clone)]
pub struct QrHit {
    pub token: String,
    pub angle: f64,
}

#[derive(Debug, Clone)]
pub struct FlattenedQrOutcome {
    pub token: Option<String>,
    pub rotated_180: bool,
    pub two_up: bool,
}

#[derive(Debug, Clone, Default)]
pub struct PageQrsOutcome {
    pub whole: Option<String>,
    pub left: Option<String>,
    pub right: Option<String>,
}

/// Validates `^SAS2:[a-f0-9]{64}$` matching `setTokenSchema` in `types/scan.ts`.
pub fn is_valid_set_token(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 69 || &bytes[..5] != b"SAS2:" {
        return false;
    }
    bytes[5..]
        .iter()
        .all(|&b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn decode_qr_in_rect(
    rgba: &[u8],
    img_w: usize,
    img_h: usize,
    rx: usize,
    ry: usize,
    rw: usize,
    rh: usize,
) -> Option<QrHit> {
    if rw < 16 || rh < 16 || rx + rw > img_w || ry + rh > img_h || rgba.len() < img_w * img_h * 4 {
        return None;
    }
    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(rw, rh, |x, y| {
        let i = ((ry + y) * img_w + (rx + x)) * 4;
        ((54_u32 * rgba[i] as u32 + 183_u32 * rgba[i + 1] as u32 + 19_u32 * rgba[i + 2] as u32)
            >> 8) as u8
    });
    let grids = prepared.detect_grids();
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode() {
            if is_valid_set_token(&content) {
                // `rqrr` grid.bounds are [top_left, top_right, bottom_right, bottom_left].
                let tl = grid.bounds[0];
                let tr = grid.bounds[1];
                let angle = ((tr.y - tl.y) as f64).atan2((tr.x - tl.x) as f64);
                return Some(QrHit {
                    token: content,
                    angle,
                });
            }
        }
    }
    None
}

pub fn read_page_qrs(rgba: &[u8], width: usize, height: usize) -> PageQrsOutcome {
    let whole = decode_qr_in_rect(rgba, width, height, 0, 0, width, height).map(|h| h.token);
    let half = width / 2;
    let left = decode_qr_in_rect(rgba, width, height, 0, 0, half, height).map(|h| h.token);
    let right =
        decode_qr_in_rect(rgba, width, height, half, 0, width - half, height).map(|h| h.token);
    PageQrsOutcome { whole, left, right }
}

fn inspect_leaf(
    rgba: &[u8],
    img_w: usize,
    img_h: usize,
    leaf_x: usize,
    leaf_w: usize,
) -> Option<(String, bool)> {
    let tr_x = leaf_x + (leaf_w as f64 * 0.5).floor() as usize;
    let tr_y = (img_h as f64 * 0.05).floor() as usize;
    let tr_w = ((leaf_w as f64 * 0.49).ceil() as usize).min(leaf_x + leaf_w - tr_x);
    let tr_h = ((img_h as f64 * 0.36).ceil() as usize).min(img_h - tr_y);
    if let Some(hit) = decode_qr_in_rect(rgba, img_w, img_h, tr_x, tr_y, tr_w, tr_h) {
        if hit.angle.abs() <= 0.35 {
            return Some((hit.token, false));
        }
    }

    let bl_x = leaf_x + (leaf_w as f64 * 0.01).floor() as usize;
    let bl_y = (img_h as f64 * 0.59).floor() as usize;
    let bl_w = ((leaf_w as f64 * 0.49).ceil() as usize).min(leaf_x + leaf_w - bl_x);
    let bl_h = ((img_h as f64 * 0.36).ceil() as usize).min(img_h - bl_y);
    if let Some(hit) = decode_qr_in_rect(rgba, img_w, img_h, bl_x, bl_y, bl_w, bl_h) {
        if hit.angle.abs() >= PI * 0.65 {
            return Some((hit.token, true));
        }
    }

    if let Some(hit) = decode_qr_in_rect(rgba, img_w, img_h, leaf_x, 0, leaf_w, img_h) {
        if hit.angle.abs() >= PI * 0.65 {
            return Some((hit.token, true));
        }
        if hit.angle.abs() <= 0.35 {
            return Some((hit.token, false));
        }
    }
    None
}

pub fn orient_and_read_flattened_qr_in_place(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    single: bool,
) -> FlattenedQrOutcome {
    if !single {
        let half = width / 2;
        let left = inspect_leaf(rgba, width, height, 0, half);
        let right = inspect_leaf(rgba, width, height, half, width - half);
        let two_up = left.is_some() && right.is_some();
        let found = left
            .or(right)
            .or_else(|| inspect_leaf(rgba, width, height, 0, width));
        if let Some((token, upside_down)) = found {
            if upside_down {
                rotate_rgba_180_in_place(rgba, width, height);
            }
            return FlattenedQrOutcome {
                token: Some(token),
                rotated_180: upside_down,
                two_up,
            };
        }
        return FlattenedQrOutcome {
            token: None,
            rotated_180: false,
            two_up: false,
        };
    }

    if let Some((token, upside_down)) = inspect_leaf(rgba, width, height, 0, width) {
        if upside_down {
            rotate_rgba_180_in_place(rgba, width, height);
        }
        return FlattenedQrOutcome {
            token: Some(token),
            rotated_180: upside_down,
            two_up: false,
        };
    }

    FlattenedQrOutcome {
        token: None,
        rotated_180: false,
        two_up: false,
    }
}
