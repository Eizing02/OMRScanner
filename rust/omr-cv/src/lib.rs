//! ScanSob WebAssembly CV core (`scansob-omr-cv`).
//! Zero-glue `extern "C"` ABI using reusable linear-memory buffers to avoid
//! per-frame heap churn in continuous mobile camera scanning.

pub mod fiducials;
pub mod qr;
pub mod warp;

use std::cell::RefCell;

use fiducials::{detect_live_fiducials, refine_fiducials_on_raster, FiducialScratch, Point};
use qr::{orient_and_read_flattened_qr_in_place, read_page_qrs};
use warp::warp_raster_from_fiducials;

const RESULT_SLOTS: usize = 24;

struct CvWorkspace {
    input_buf: Vec<u8>,
    output_buf: Vec<u8>,
    output_len: usize,
    token_buf: Vec<u8>,
    result_f64: [f64; RESULT_SLOTS],
    scratch: FiducialScratch,
}

impl CvWorkspace {
    fn new() -> Self {
        Self {
            input_buf: Vec::new(),
            output_buf: Vec::new(),
            output_len: 0,
            token_buf: Vec::new(),
            result_f64: [0.0; RESULT_SLOTS],
            scratch: FiducialScratch::default(),
        }
    }

    fn reset(&mut self) {
        self.input_buf.clear();
        self.input_buf.shrink_to_fit();
        self.output_buf.clear();
        self.output_buf.shrink_to_fit();
        self.output_len = 0;
        self.token_buf.clear();
        self.token_buf.shrink_to_fit();
        self.result_f64 = [0.0; RESULT_SLOTS];
        self.scratch.reset();
    }
}

thread_local! {
    static WORKSPACE: RefCell<CvWorkspace> = RefCell::new(CvWorkspace::new());
}

/// Ensures the reusable input RGBA buffer has at least `byte_len` bytes and returns its pointer.
#[no_mangle]
pub extern "C" fn cv_input_ptr(byte_len: usize) -> *mut u8 {
    WORKSPACE.with(|ws| {
        let mut ws = ws.borrow_mut();
        if ws.input_buf.len() < byte_len {
            ws.input_buf.resize(byte_len, 0);
        }
        ws.input_buf.as_mut_ptr()
    })
}

/// Returns pointer to the reusable warped output RGBA buffer.
#[no_mangle]
pub extern "C" fn cv_output_ptr() -> *const u8 {
    WORKSPACE.with(|ws| ws.borrow().output_buf.as_ptr())
}

/// Returns active byte length of the last warped output RGBA buffer.
#[no_mangle]
pub extern "C" fn cv_output_len() -> usize {
    WORKSPACE.with(|ws| ws.borrow().output_len)
}

/// Returns pointer to the fixed 24-slot `f64` scalar result array.
#[no_mangle]
pub extern "C" fn cv_result_f64_ptr() -> *const f64 {
    WORKSPACE.with(|ws| ws.borrow().result_f64.as_ptr())
}

/// Returns pointer to the UTF-8 QR token buffer.
#[no_mangle]
pub extern "C" fn cv_token_ptr() -> *const u8 {
    WORKSPACE.with(|ws| ws.borrow().token_buf.as_ptr())
}

/// Returns byte length of the UTF-8 QR token buffer.
#[no_mangle]
pub extern "C" fn cv_token_len() -> usize {
    WORKSPACE.with(|ws| ws.borrow().token_buf.len())
}

/// Releases scratch memory when camera stops or unmounts.
#[no_mangle]
pub extern "C" fn cv_reset_buffers() {
    WORKSPACE.with(|ws| ws.borrow_mut().reset());
}

/// Runs 4-corner live fiducial detection on `input_buf`.
/// Populates `result_f64`:
/// - `[0]`: count (0..4)
/// - `[1]`: has_quad (0 or 1)
/// - `[2..6]`: locked flags (0 or 1) for TL, TR, BR, BL
/// - `[6..14]`: corner pairs `(x, y)` for TL, TR, BR, BL (NaN if absent)
/// - `[14..22]`: validated quad pairs `(x, y)` for TL, TR, BR, BL
#[no_mangle]
pub extern "C" fn cv_detect_live_fiducials(width: u32, height: u32, single: u32) -> i32 {
    let w = width as usize;
    let h = height as usize;
    let needed = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) if n > 0 => n,
        _ => return -1,
    };
    WORKSPACE.with(|ws| {
        let mut ws = ws.borrow_mut();
        if ws.input_buf.len() < needed {
            return -1;
        }
        let CvWorkspace {
            input_buf,
            result_f64,
            scratch,
            ..
        } = &mut *ws;
        let res = detect_live_fiducials(&input_buf[..needed], w, h, single != 0, scratch);
        result_f64.fill(f64::NAN);
        result_f64[0] = res.count as f64;
        result_f64[1] = if res.quad.is_some() { 1.0 } else { 0.0 };
        for i in 0..4 {
            result_f64[2 + i] = if res.locked[i] { 1.0 } else { 0.0 };
            if let Some(pt) = res.corners[i] {
                result_f64[6 + i * 2] = pt.x;
                result_f64[6 + i * 2 + 1] = pt.y;
            }
        }
        if let Some(q) = res.quad {
            for i in 0..4 {
                result_f64[14 + i * 2] = q[i].x;
                result_f64[14 + i * 2 + 1] = q[i].y;
            }
        }
        res.count as i32
    })
}

/// Refines 4 fiducials on `input_buf` and performs direct projective warp into `output_buf`.
/// Stores `[out_w, out_h]` in `result_f64[0..2]`. Returns 1 on success, 0 on failure.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn cv_refine_and_warp_fiducials(
    width: u32,
    height: u32,
    single: u32,
    sheet_w: f64,
    sheet_h: f64,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    x3: f64,
    y3: f64,
) -> i32 {
    let w = width as usize;
    let h = height as usize;
    let needed = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) if n > 0 => n,
        _ => return 0,
    };
    let approx = [
        Point { x: x0, y: y0 },
        Point { x: x1, y: y1 },
        Point { x: x2, y: y2 },
        Point { x: x3, y: y3 },
    ];
    WORKSPACE.with(|ws| {
        let mut ws = ws.borrow_mut();
        if ws.input_buf.len() < needed {
            return 0;
        }
        let CvWorkspace {
            input_buf,
            output_buf,
            output_len,
            result_f64,
            scratch,
            ..
        } = &mut *ws;
        let refined =
            refine_fiducials_on_raster(&input_buf[..needed], w, h, approx, scratch).unwrap_or(approx);
        match warp_raster_from_fiducials(
            &input_buf[..needed],
            w,
            h,
            refined,
            sheet_w,
            sheet_h,
            single != 0,
            output_buf,
        ) {
            Some((out_w, out_h)) => {
                *output_len = out_w * out_h * 4;
                result_f64[0] = out_w as f64;
                result_f64[1] = out_h as f64;
                1
            }
            None => {
                *output_len = 0;
                0
            }
        }
    })
}

/// Reads SAS2 QR from a flattened sheet and rotates 180° in-place if upside down.
/// If `use_output_buf != 0`, operates directly on `output_buf` from the previous warp.
/// Populates `result_f64`: `[found, rotated180, two_up]`, and writes UTF-8 token to `token_buf`.
#[no_mangle]
pub extern "C" fn cv_orient_and_read_qr(
    width: u32,
    height: u32,
    single: u32,
    use_output_buf: u32,
) -> i32 {
    let w = width as usize;
    let h = height as usize;
    let needed = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) if n > 0 => n,
        _ => return 0,
    };
    WORKSPACE.with(|ws| {
        let mut ws = ws.borrow_mut();
        let CvWorkspace {
            input_buf,
            output_buf,
            token_buf,
            result_f64,
            ..
        } = &mut *ws;
        let target = if use_output_buf != 0 {
            if output_buf.len() < needed {
                return 0;
            }
            &mut output_buf[..needed]
        } else {
            if input_buf.len() < needed {
                return 0;
            }
            &mut input_buf[..needed]
        };
        let outcome = orient_and_read_flattened_qr_in_place(target, w, h, single != 0);
        token_buf.clear();
        if let Some(tok) = outcome.token {
            token_buf.extend_from_slice(tok.as_bytes());
            result_f64[0] = 1.0;
            result_f64[1] = if outcome.rotated_180 { 1.0 } else { 0.0 };
            result_f64[2] = if outcome.two_up { 1.0 } else { 0.0 };
            1
        } else {
            result_f64[0] = 0.0;
            result_f64[1] = 0.0;
            result_f64[2] = 0.0;
            0
        }
    })
}

/// Reads whole, left, and right page QRs from `input_buf`.
/// Writes `whole\nleft\nright` into `token_buf` (empty segments for missing QRs).
/// Returns bitmask: 1=whole, 2=left, 4=right.
#[no_mangle]
pub extern "C" fn cv_read_page_qrs(width: u32, height: u32) -> i32 {
    let w = width as usize;
    let h = height as usize;
    let needed = match w.checked_mul(h).and_then(|n| n.checked_mul(4)) {
        Some(n) if n > 0 => n,
        _ => return 0,
    };
    WORKSPACE.with(|ws| {
        let mut ws = ws.borrow_mut();
        if ws.input_buf.len() < needed {
            return 0;
        }
        let CvWorkspace {
            input_buf,
            token_buf,
            ..
        } = &mut *ws;
        let res = read_page_qrs(&input_buf[..needed], w, h);
        token_buf.clear();
        let mut mask = 0;
        if let Some(ref s) = res.whole {
            token_buf.extend_from_slice(s.as_bytes());
            mask |= 1;
        }
        token_buf.push(b'\n');
        if let Some(ref s) = res.left {
            token_buf.extend_from_slice(s.as_bytes());
            mask |= 2;
        }
        token_buf.push(b'\n');
        if let Some(ref s) = res.right {
            token_buf.extend_from_slice(s.as_bytes());
            mask |= 4;
        }
        mask
    })
}

#[cfg(test)]
mod tests {
    use crate::fiducials::{detect_live_fiducials, FiducialScratch};
    use crate::qr::{is_valid_set_token, orient_and_read_flattened_qr_in_place};
    use crate::warp::{rotate_rgba_180_in_place, warp_raster_from_fiducials};

    const TEST_TOKEN: &str =
        "SAS2:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn draw_rect(buf: &mut [u8], w: usize, h: usize, x0: usize, y0: usize, rw: usize, rh: usize, c: u8) {
        for y in y0..(y0 + rh).min(h) {
            for x in x0..(x0 + rw).min(w) {
                let i = (y * w + x) * 4;
                buf[i] = c;
                buf[i + 1] = c;
                buf[i + 2] = c;
                buf[i + 3] = 255;
            }
        }
    }

    fn draw_qr(buf: &mut [u8], img_w: usize, img_h: usize, x0: usize, y0: usize, size: usize, payload: &str) {
        let code = qrcode::QrCode::new(payload.as_bytes()).unwrap();
        let modules = code.width();
        let quiet = 4;
        let total = modules + quiet * 2;
        let cell = (size / total).max(2);
        let actual = total * cell;
        draw_rect(buf, img_w, img_h, x0, y0, actual, actual, 255);
        for my in 0..modules {
            for mx in 0..modules {
                if code[(mx, my)] == qrcode::Color::Dark {
                    draw_rect(
                        buf,
                        img_w,
                        img_h,
                        x0 + (mx + quiet) * cell,
                        y0 + (my + quiet) * cell,
                        cell,
                        cell,
                        0,
                    );
                }
            }
        }
    }

    #[test]
    fn validates_sas2_tokens_strictly() {
        assert!(is_valid_set_token(TEST_TOKEN));
        assert!(!is_valid_set_token("SAS1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_set_token("SAS2:short"));
        assert!(!is_valid_set_token("SAS2:0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef"));
    }

    #[test]
    fn detects_four_fiducials_and_warps_cleanly() {
        let fw = 640;
        let fh = 853;
        let mut frame = vec![55_u8; fw * fh * 4];
        for i in (3..frame.len()).step_by(4) {
            frame[i] = 255;
        }
        // Place half-A4 white sheet centered at ~74% height
        let ph = (fh as f64 * 0.74).round() as usize;
        let pw = (ph as f64 * (148.5 / 210.0)).round() as usize;
        let left = (fw - pw) / 2;
        let top = (fh - ph) / 2;
        draw_rect(&mut frame, fw, fh, left, top, pw, ph, 255);

        let sx = pw as f64 / 148.5;
        let sy = ph as f64 / 210.0;
        let ms = (3.0 * sx).round() as usize;
        let markers = [
            (6.0, 6.0),
            (148.5 - 9.0, 6.0),
            (148.5 - 9.0, 201.0),
            (6.0, 201.0),
        ];
        for (mx, my) in markers {
            draw_rect(
                &mut frame,
                fw,
                fh,
                left + (mx * sx).round() as usize,
                top + (my * sy).round() as usize,
                ms,
                ms,
                0,
            );
        }
        draw_qr(
            &mut frame,
            fw,
            fh,
            left + (108.0 * sx).round() as usize,
            top + (29.0 * sy).round() as usize,
            (28.0 * sx).round() as usize,
            TEST_TOKEN,
        );

        let mut scratch = FiducialScratch::default();
        let res = detect_live_fiducials(&frame, fw, fh, true, &mut scratch);
        assert_eq!(res.count, 4);
        let quad = res.quad.expect("expected valid 4-corner quad");

        let mut warped = Vec::new();
        let (ow, oh) = warp_raster_from_fiducials(&frame, fw, fh, quad, 148.5, 210.0, true, &mut warped)
            .expect("warp failed");
        assert_eq!((ow, oh), (900, 1273));

        // Upright QR read
        let upright = orient_and_read_flattened_qr_in_place(&mut warped, ow, oh, true);
        assert_eq!(upright.token.as_deref(), Some(TEST_TOKEN));
        assert!(!upright.rotated_180);

        // Rotate 180° upside-down and verify auto-correction
        rotate_rgba_180_in_place(&mut warped, ow, oh);
        let inverted = orient_and_read_flattened_qr_in_place(&mut warped, ow, oh, true);
        assert_eq!(inverted.token.as_deref(), Some(TEST_TOKEN));
        assert!(inverted.rotated_180);

        // Now it should be upright again
        let check_again = orient_and_read_flattened_qr_in_place(&mut warped, ow, oh, true);
        assert_eq!(check_again.token.as_deref(), Some(TEST_TOKEN));
        assert!(!check_again.rotated_180);
    }
}
