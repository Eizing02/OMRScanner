//! Direct single-pass projective warp from 4 fiducial centers into standardized
//! 900x1273 (single) or 1800x1273 (A4) template space, plus in-place 180° rotation.

use crate::fiducials::Quad;

const FIDUCIAL_INSET_MM: f64 = 7.5;

pub fn warp_raster_from_fiducials(
    src_rgba: &[u8],
    src_w: usize,
    src_h: usize,
    marker_quad: Quad,
    sheet_w: f64,
    sheet_h: f64,
    single: bool,
    out_rgba: &mut Vec<u8>,
) -> Option<(usize, usize)> {
    if src_w < 2 || src_h < 2 || src_rgba.len() < src_w * src_h * 4 {
        return None;
    }
    let out_w: usize = if single { 900 } else { 1800 };
    let aspect = if single { 210.0 / 148.5 } else { 210.0 / 297.0 };
    let out_h: usize = (out_w as f64 * aspect).round() as usize;

    let sx = out_w as f64 / sheet_w;
    let sy = out_h as f64 / sheet_h;
    let x0 = FIDUCIAL_INSET_MM * sx;
    let x1 = (sheet_w - FIDUCIAL_INSET_MM) * sx;
    let y0 = FIDUCIAL_INSET_MM * sy;
    let y1 = (sheet_h - FIDUCIAL_INSET_MM) * sy;
    let inv_span_x = 1.0 / (x1 - x0);
    let inv_span_y = 1.0 / (y1 - y0);

    let sw = src_w as f64;
    let sh = src_h as f64;
    let p0x = marker_quad[0].x * sw;
    let p0y = marker_quad[0].y * sh;
    let p1x = marker_quad[1].x * sw;
    let p1y = marker_quad[1].y * sh;
    let p2x = marker_quad[2].x * sw;
    let p2y = marker_quad[2].y * sh;
    let p3x = marker_quad[3].x * sw;
    let p3y = marker_quad[3].y * sh;

    let dx1 = p1x - p2x;
    let dx2 = p3x - p2x;
    let dx3 = p0x - p1x + p2x - p3x;
    let dy1 = p1y - p2y;
    let dy2 = p3y - p2y;
    let dy3 = p0y - p1y + p2y - p3y;
    let det = dx1 * dy2 - dx2 * dy1;
    if det.abs() < 1e-8 {
        return None;
    }
    let g = (dx3 * dy2 - dx2 * dy3) / det;
    let h = (dx1 * dy3 - dx3 * dy1) / det;
    let a = p1x - p0x + g * p1x;
    let b = p3x - p0x + h * p3x;
    let c = p0x;
    let d = p1y - p0y + g * p1y;
    let e = p3y - p0y + h * p3y;
    let f = p0y;

    let needed = out_w * out_h * 4;
    out_rgba.resize(needed, 255);
    let out = &mut out_rgba[..needed];

    let w_max = (src_w - 1) as f64;
    let h_max = (src_h - 1) as f64;
    let w_max_u = src_w - 1;
    let h_max_u = src_h - 1;
    let row_stride = src_w * 4;

    // Precompute linear increments across each row:
    // num_x(x) = a*u + b*v + c = row_num_x + x * step_num_x
    // num_y(x) = d*u + e*v + f = row_num_y + x * step_num_y
    // denom(x) = g*u + h*v + 1 = row_denom + x * step_denom
    let u0 = -x0 * inv_span_x;
    let step_num_x = a * inv_span_x;
    let step_num_y = d * inv_span_x;
    let step_denom = g * inv_span_x;

    for y in 0..out_h {
        let v = (y as f64 - y0) * inv_span_y;
        let mut num_x = a * u0 + b * v + c;
        let mut num_y = d * u0 + e * v + f;
        let mut denom = g * u0 + h * v + 1.0;
        let out_row = y * out_w * 4;

        for x in 0..out_w {
            let idx = out_row + x * 4;
            if denom <= 1e-6 {
                out[idx] = 255;
                out[idx + 1] = 255;
                out[idx + 2] = 255;
                out[idx + 3] = 255;
            } else {
                let inv_d = 1.0 / denom;
                let src_x = num_x * inv_d;
                let src_y = num_y * inv_d;
                if src_x < 0.0 || src_y < 0.0 || src_x > w_max || src_y > h_max {
                    out[idx] = 255;
                    out[idx + 1] = 255;
                    out[idx + 2] = 255;
                    out[idx + 3] = 255;
                } else {
                    let ix = src_x as usize;
                    let iy = src_y as usize;
                    let ix1 = (ix + 1).min(w_max_u);
                    let iy1 = (iy + 1).min(h_max_u);
                    let fx = (src_x - ix as f64) as f32;
                    let fy = (src_y - iy as f64) as f32;
                    let ifx = 1.0 - fx;
                    let ify = 1.0 - fy;
                    let w00 = ifx * ify;
                    let w10 = fx * ify;
                    let w01 = ifx * fy;
                    let w11 = fx * fy;

                    let row0 = iy * row_stride;
                    let row1 = iy1 * row_stride;
                    let p00 = row0 + ix * 4;
                    let p10 = row0 + ix1 * 4;
                    let p01 = row1 + ix * 4;
                    let p11 = row1 + ix1 * 4;

                    let r = src_rgba[p00] as f32 * w00
                        + src_rgba[p10] as f32 * w10
                        + src_rgba[p01] as f32 * w01
                        + src_rgba[p11] as f32 * w11;
                    let gr = src_rgba[p00 + 1] as f32 * w00
                        + src_rgba[p10 + 1] as f32 * w10
                        + src_rgba[p01 + 1] as f32 * w01
                        + src_rgba[p11 + 1] as f32 * w11;
                    let bl = src_rgba[p00 + 2] as f32 * w00
                        + src_rgba[p10 + 2] as f32 * w10
                        + src_rgba[p01 + 2] as f32 * w01
                        + src_rgba[p11 + 2] as f32 * w11;

                    out[idx] = (r + 0.5) as u8;
                    out[idx + 1] = (gr + 0.5) as u8;
                    out[idx + 2] = (bl + 0.5) as u8;
                    out[idx + 3] = 255;
                }
            }
            num_x += step_num_x;
            num_y += step_num_y;
            denom += step_denom;
        }
    }

    Some((out_w, out_h))
}

pub fn rotate_rgba_180_in_place(rgba: &mut [u8], width: usize, height: usize) {
    let total = width * height;
    if rgba.len() < total * 4 || total <= 1 {
        return;
    }
    let half = total / 2;
    for i in 0..half {
        let a = i * 4;
        let b = (total - 1 - i) * 4;
        for c in 0..4 {
            rgba.swap(a + c, b + c);
        }
    }
}
