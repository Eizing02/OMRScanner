//! 4-corner fiducial marker detection and sub-pixel centroid refinement.
//! Mirrors `lib/omr/capture-quality.ts` thresholds and geometry invariants.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

pub type Quad = [Point; 4];

#[derive(Debug, Clone, Copy)]
pub struct NormRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone)]
pub struct FiducialResult {
    pub corners: [Option<Point>; 4],
    pub locked: [bool; 4],
    pub count: usize,
    pub quad: Option<Quad>,
}

#[derive(Default)]
pub struct FiducialScratch {
    gray: Vec<f32>,
    integral: Vec<f64>,
    samples: Vec<f64>,
}

impl FiducialScratch {
    pub fn reset(&mut self) {
        self.gray.clear();
        self.gray.shrink_to_fit();
        self.integral.clear();
        self.integral.shrink_to_fit();
        self.samples.clear();
        self.samples.shrink_to_fit();
    }
}

pub fn polygon_area(quad: &Quad) -> f64 {
    let mut sum = 0.0;
    for i in 0..4 {
        let p = quad[i];
        let n = quad[(i + 1) % 4];
        sum += p.x * n.y - p.y * n.x;
    }
    sum.abs() * 0.5
}

pub fn valid_quad(quad: &Quad) -> bool {
    for p in quad {
        if !p.x.is_finite() || !p.y.is_finite() || p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0
        {
            return false;
        }
    }
    if polygon_area(quad) <= 0.04 {
        return false;
    }
    for i in 0..4 {
        let p = quad[i];
        let a = quad[(i + 1) % 4];
        let b = quad[(i + 2) % 4];
        let cross = (a.x - p.x) * (b.y - a.y) - (a.y - p.y) * (b.x - a.x);
        if cross <= 0.0 {
            return false;
        }
    }
    true
}

fn clamp_rect(x0: f64, y0: f64, x1: f64, y1: f64) -> NormRect {
    let ax0 = x0.clamp(0.002, 0.95);
    let ay0 = y0.clamp(0.002, 0.95);
    let ax1 = x1.clamp(ax0 + 0.04, 0.998);
    let ay1 = y1.clamp(ay0 + 0.04, 0.998);
    NormRect {
        x: ax0,
        y: ay0,
        width: ax1 - ax0,
        height: ay1 - ay0,
    }
}

pub fn fiducial_search_zones(width: usize, height: usize, single: bool) -> (NormRect, [NormRect; 4]) {
    let safe_w = width.max(1) as f64;
    let safe_h = height.max(1) as f64;
    let sheet_aspect = if single { 148.5 / 210.0 } else { 297.0 / 210.0 };
    let frame_aspect = safe_w / safe_h;
    let gw = if frame_aspect > sheet_aspect {
        (sheet_aspect / frame_aspect) * 0.8
    } else {
        0.86
    };
    let gh = if frame_aspect > sheet_aspect {
        0.86
    } else {
        (frame_aspect / sheet_aspect) * 0.8
    };
    let gx0 = (1.0 - gw) * 0.5;
    let gx1 = (1.0 + gw) * 0.5;
    let gy0 = (1.0 - gh) * 0.5;
    let gy1 = (1.0 + gh) * 0.5;

    let guide = NormRect {
        x: gx0,
        y: gy0,
        width: gw,
        height: gh,
    };
    let search_boxes = [
        clamp_rect(0.002, 0.002, gx0 + 0.36 * gw, gy0 + 0.3 * gh),
        clamp_rect(gx1 - 0.36 * gw, 0.002, 0.998, gy0 + 0.3 * gh),
        clamp_rect(gx1 - 0.36 * gw, gy1 - 0.3 * gh, 0.998, 0.998),
        clamp_rect(0.002, gy1 - 0.3 * gh, gx0 + 0.36 * gw, 0.998),
    ];
    (guide, search_boxes)
}

#[inline]
fn box_sum_and_area(
    integral: &[f64],
    stride: usize,
    rx0: isize,
    ry0: isize,
    rx1: isize,
    ry1: isize,
    x0: isize,
    y0: isize,
    x1: isize,
    y1: isize,
) -> (f64, isize) {
    let ax0 = x0.max(rx0) - rx0;
    let ay0 = y0.max(ry0) - ry0;
    let ax1 = x1.min(rx1) - rx0;
    let ay1 = y1.min(ry1) - ry0;
    if ax1 < ax0 || ay1 < ay0 {
        return (0.0, 0);
    }
    let area = (ax1 - ax0 + 1) * (ay1 - ay0 + 1);
    let uax0 = ax0 as usize;
    let uay0 = ay0 as usize;
    let uax1 = (ax1 + 1) as usize;
    let uay1 = (ay1 + 1) as usize;
    let sum = integral[uay1 * stride + uax1]
        - integral[uay0 * stride + uax1]
        - integral[uay1 * stride + uax0]
        + integral[uay0 * stride + uax0];
    (sum, area)
}

#[inline]
fn box_mean_only(
    integral: &[f64],
    stride: usize,
    rx0: isize,
    ry0: isize,
    rx1: isize,
    ry1: isize,
    x0: isize,
    y0: isize,
    x1: isize,
    y1: isize,
) -> f64 {
    let (sum, area) = box_sum_and_area(integral, stride, rx0, ry0, rx1, ry1, x0, y0, x1, y1);
    if area <= 0 {
        0.0
    } else {
        sum / (area as f64)
    }
}

fn find_live_fiducial_in_zone(
    rgba: &[u8],
    img_w: usize,
    img_h: usize,
    zone: NormRect,
    corner_index: usize,
    expected_sheet_height_px: f64,
    scratch: &mut FiducialScratch,
) -> Option<(Point, f64)> {
    let rx0 = ((zone.x * img_w as f64).floor() as isize).max(0);
    let ry0 = ((zone.y * img_h as f64).floor() as isize).max(0);
    let rx1 = (((zone.x + zone.width) * img_w as f64).ceil() as isize).min(img_w as isize - 1);
    let ry1 = (((zone.y + zone.height) * img_h as f64).ceil() as isize).min(img_h as isize - 1);
    let rw_i = rx1 - rx0 + 1;
    let rh_i = ry1 - ry0 + 1;
    if rw_i < 16 || rh_i < 16 {
        return None;
    }
    let rw = rw_i as usize;
    let rh = rh_i as usize;
    let stride = rw + 1;

    scratch.gray.resize(rw * rh, 0.0);
    scratch.integral.resize(stride * (rh + 1), 0.0);
    for v in &mut scratch.integral[..stride] {
        *v = 0.0;
    }

    let gray = &mut scratch.gray[..rw * rh];
    let integral = &mut scratch.integral[..stride * (rh + 1)];

    for y in 0..rh {
        let mut row_sum = 0.0_f64;
        let src_row = (ry0 as usize + y) * img_w + rx0 as usize;
        let g_row = y * rw;
        let prev_row = y * stride;
        let curr_row = (y + 1) * stride;
        integral[curr_row] = 0.0;
        for x in 0..rw {
            let i = (src_row + x) * 4;
            let g = rgba[i] as f64 * 0.2126
                + rgba[i + 1] as f64 * 0.7152
                + rgba[i + 2] as f64 * 0.0722;
            gray[g_row + x] = g as f32;
            row_sum += g;
            integral[curr_row + x + 1] = integral[prev_row + x + 1] + row_sum;
        }
    }

    let mm_px = (expected_sheet_height_px / 245.0).max(2.0);
    let raw_radii = [
        ((mm_px * 0.55).round() as isize).max(2),
        ((mm_px * 0.8).round() as isize).max(2),
        ((mm_px * 1.1).round() as isize).max(3),
        ((mm_px * 1.45).round() as isize).max(4),
        ((mm_px * 1.85).round() as isize).max(5),
    ];
    let mut radii = [0_isize; 5];
    let mut radii_len = 0_usize;
    for r in raw_radii {
        if !radii[..radii_len].contains(&r) {
            radii[radii_len] = r;
            radii_len += 1;
        }
    }
    let step = (radii[0] / 2).max(1);

    let mut best_score = f64::NEG_INFINITY;
    let mut best_x = -1_isize;
    let mut best_y = -1_isize;
    let mut best_mid = 150.0_f64;
    let mut best_span = 6.0_f64;

    for &r in &radii[..radii_len] {
        let mix = ((r as f64 * 1.85).round() as isize).max(r + 2);
        let mox = ((r as f64 * 3.1).round() as isize).max(mix + 2);
        let min_x = rx0 + r;
        let max_x = rx1 - r;
        let min_y = ry0 + r;
        let max_y = ry1 - r;
        let limit = (r as f64 * 3.6).ceil() as isize;
        let min_span = r as f64 * 1.4;
        let max_span = r as f64 * 3.5;

        let mut cy = min_y;
        while cy <= max_y {
            let ly = (cy - ry0) as usize;
            let g_row = ly * rw;
            let mut cx = min_x;
            while cx <= max_x {
                let lx = (cx - rx0) as usize;
                if gray[g_row + lx] > 150.0 {
                    cx += step;
                    continue;
                }

                let cax0 = lx - r as usize;
                let cay0 = ly - r as usize;
                let cax1 = lx + r as usize;
                let cay1 = ly + r as usize;
                let core_area = ((cax1 - cax0 + 1) * (cay1 - cay0 + 1)) as isize;
                if core_area < 9 {
                    cx += step;
                    continue;
                }
                let core_sum = integral[(cay1 + 1) * stride + (cax1 + 1)]
                    - integral[cay0 * stride + (cax1 + 1)]
                    - integral[(cay1 + 1) * stride + cax0]
                    + integral[cay0 * stride + cax0];
                let core_mean = core_sum / (core_area as f64);
                if core_mean > 142.0 {
                    cx += step;
                    continue;
                }

                // Reject hollow frames/digits/rings: all 4 sub-quadrants must be dark.
                if box_mean_only(integral, stride, rx0, ry0, rx1, ry1, cx - r, cy - r, cx, cy)
                    > 158.0
                    || box_mean_only(integral, stride, rx0, ry0, rx1, ry1, cx, cy - r, cx + r, cy)
                        > 158.0
                    || box_mean_only(integral, stride, rx0, ry0, rx1, ry1, cx - r, cy, cx, cy + r)
                        > 158.0
                    || box_mean_only(integral, stride, rx0, ry0, rx1, ry1, cx, cy, cx + r, cy + r)
                        > 158.0
                {
                    cx += step;
                    continue;
                }

                let strip_rects = [
                    (cx - mix, cy - mox, cx + mix, cy - mix),
                    (cx - mix, cy + mix, cx + mix, cy + mox),
                    (cx - mox, cy - mix, cx - mix, cy + mix),
                    (cx + mix, cy - mix, cx + mox, cy + mix),
                ];
                let mut valid_strips = 0_usize;
                let mut moat_weighted = 0.0_f64;
                let mut moat_area = 0_isize;
                let mut strip_ok = true;
                for (x0, y0, x1, y1) in strip_rects {
                    let (sum, area) =
                        box_sum_and_area(integral, stride, rx0, ry0, rx1, ry1, x0, y0, x1, y1);
                    if area < 6 {
                        continue;
                    }
                    let mean = sum / (area as f64);
                    if mean < 85.0 || mean - core_mean < 34.0 {
                        strip_ok = false;
                        break;
                    }
                    valid_strips += 1;
                    moat_weighted += sum;
                    moat_area += area;
                }
                if !strip_ok || valid_strips < 2 {
                    cx += step;
                    continue;
                }

                let moat_mean = moat_weighted / (moat_area as f64);
                let contrast = moat_mean - core_mean;
                if contrast < 42.0 {
                    cx += step;
                    continue;
                }

                let mid = (core_mean + moat_mean) * 0.5;
                let mid32 = mid as f32;
                let mut rl = 0_isize;
                let mut rr = 0_isize;
                let mut ru = 0_isize;
                let mut rd = 0_isize;
                let lx_i = lx as isize;
                let ly_i = ly as isize;
                while rl <= limit && lx_i - rl >= 0 && gray[g_row + (lx_i - rl) as usize] < mid32 {
                    rl += 1;
                }
                while rr <= limit && lx_i + rr < rw_i && gray[g_row + (lx_i + rr) as usize] < mid32
                {
                    rr += 1;
                }
                while ru <= limit
                    && ly_i - ru >= 0
                    && gray[((ly_i - ru) as usize) * rw + lx] < mid32
                {
                    ru += 1;
                }
                while rd <= limit
                    && ly_i + rd < rh_i
                    && gray[((ly_i + rd) as usize) * rw + lx] < mid32
                {
                    rd += 1;
                }
                let span_x = (rl + rr - 1) as f64;
                let span_y = (ru + rd - 1) as f64;
                if span_x < min_span
                    || span_x > max_span
                    || span_y < min_span
                    || span_y > max_span
                    || span_x > span_y * 1.55
                    || span_y > span_x * 1.55
                {
                    cx += step;
                    continue;
                }

                let nx = lx as f64 / rw as f64;
                let ny = ly as f64 / rh as f64;
                let extremity = match corner_index {
                    0 => 2.0 - nx - ny,
                    1 => 1.0 + nx - ny,
                    2 => nx + ny,
                    _ => 1.0 - nx + ny,
                };
                let score = contrast + extremity * 26.0;
                if score > best_score {
                    best_score = score;
                    best_x = cx;
                    best_y = cy;
                    best_mid = mid;
                    best_span = (span_x + span_y) * 0.5;
                }
                cx += step;
            }
            cy += step;
        }
    }

    if best_x < 0 {
        return None;
    }

    let win = ((best_span * 0.75).ceil() as isize).max(3);
    let mut sum_w = 0.0_f64;
    let mut sum_x = 0.0_f64;
    let mut sum_y = 0.0_f64;
    let py0 = (best_y - win).max(ry0);
    let py1 = (best_y + win).min(ry1);
    let px0 = (best_x - win).max(rx0);
    let px1 = (best_x + win).min(rx1);
    for py in py0..=py1 {
        let g_row = ((py - ry0) as usize) * rw;
        for px in px0..=px1 {
            let w = best_mid - gray[g_row + (px - rx0) as usize] as f64;
            if w > 0.0 {
                sum_w += w;
                sum_x += px as f64 * w;
                sum_y += py as f64 * w;
            }
        }
    }
    if sum_w <= 0.0 {
        return None;
    }
    Some((
        Point {
            x: sum_x / sum_w / img_w as f64,
            y: sum_y / sum_w / img_h as f64,
        },
        best_span,
    ))
}

pub fn detect_live_fiducials(
    rgba: &[u8],
    width: usize,
    height: usize,
    single: bool,
    scratch: &mut FiducialScratch,
) -> FiducialResult {
    let (guide, search_boxes) = fiducial_search_zones(width, height, single);
    let expected_sheet_height_px = guide.height * height as f64;
    let mut found: [Option<(Point, f64)>; 4] = [None; 4];
    let mut corners: [Option<Point>; 4] = [None; 4];
    let mut locked = [false; 4];
    let mut count = 0_usize;

    for i in 0..4 {
        found[i] = find_live_fiducial_in_zone(
            rgba,
            width,
            height,
            search_boxes[i],
            i,
            expected_sheet_height_px,
            scratch,
        );
        if let Some((pt, _)) = found[i] {
            corners[i] = Some(pt);
            locked[i] = true;
            count += 1;
        }
    }

    if count < 4 {
        return FiducialResult {
            corners,
            locked,
            count,
            quad: None,
        };
    }

    let (tl, s0) = found[0].unwrap();
    let (tr, s1) = found[1].unwrap();
    let (br, s2) = found[2].unwrap();
    let (bl, s3) = found[3].unwrap();
    let quad = [tl, tr, br, bl];

    if !valid_quad(&quad) || polygon_area(&quad) < 0.1 {
        return FiducialResult {
            corners,
            locked,
            count,
            quad: None,
        };
    }

    let max_size = s0.max(s1).max(s2).max(s3);
    let min_size = s0.min(s1).min(s2).min(s3).max(1.0);
    if max_size / min_size > 2.4 {
        return FiducialResult {
            corners,
            locked,
            count,
            quad: None,
        };
    }

    let w = width as f64;
    let h = height as f64;
    let top_w = ((tr.x - tl.x) * w).hypot((tr.y - tl.y) * h);
    let bot_w = ((br.x - bl.x) * w).hypot((br.y - bl.y) * h);
    let right_h = ((br.x - tr.x) * w).hypot((br.y - tr.y) * h);
    let left_h = ((bl.x - tl.x) * w).hypot((bl.y - tl.y) * h);
    let angle = ((tr.y - tl.y) * h).atan2((tr.x - tl.x) * w);
    let ratio = (top_w + bot_w) / (left_h + right_h).max(1.0);
    let ratio_ok = if single {
        (0.45..=0.96).contains(&ratio)
    } else {
        (1.05..=1.92).contains(&ratio)
    };
    let perspective_max = (top_w / bot_w)
        .max(bot_w / top_w)
        .max(left_h / right_h)
        .max(right_h / left_h);
    if !ratio_ok || perspective_max > 1.65 || angle.abs() > 0.46 {
        return FiducialResult {
            corners,
            locked,
            count,
            quad: None,
        };
    }

    FiducialResult {
        corners,
        locked,
        count,
        quad: Some(quad),
    }
}

pub fn refine_fiducials_on_raster(
    rgba: &[u8],
    width: usize,
    height: usize,
    approx_quad: Quad,
    scratch: &mut FiducialScratch,
) -> Option<Quad> {
    let w_f = width as f64;
    let h_f = height as f64;
    let span_x = (((approx_quad[1].x - approx_quad[0].x) * w_f)
        .hypot((approx_quad[1].y - approx_quad[0].y) * h_f))
        .min(
            ((approx_quad[2].x - approx_quad[3].x) * w_f)
                .hypot((approx_quad[2].y - approx_quad[3].y) * h_f),
        );
    let span_y = (((approx_quad[3].x - approx_quad[0].x) * w_f)
        .hypot((approx_quad[3].y - approx_quad[0].y) * h_f))
        .min(
            ((approx_quad[2].x - approx_quad[1].x) * w_f)
                .hypot((approx_quad[2].y - approx_quad[1].y) * h_f),
        );
    let win_x = ((w_f * 0.035).round() as isize).max(12);
    let win_y = ((h_f * 0.035).round() as isize).max(12);
    // Keep inner centroid window strictly inside the 7.5 mm paper margin (even on portrait A4 297mm).
    let safe_x = ((span_x * 0.018).floor() as isize).max(6);
    let safe_y = ((span_y * 0.016).floor() as isize).max(6);
    let inner_x = ((win_x as f64 * 0.55).round() as isize).min(safe_x).max(6);
    let inner_y = ((win_y as f64 * 0.55).round() as isize).min(safe_y).max(6);
    let max_x = width as isize - 1;
    let max_y = height as isize - 1;

    let gray_at = |px: usize, py: usize| -> f64 {
        let i = (py * width + px) * 4;
        rgba[i] as f64 * 0.2126 + rgba[i + 1] as f64 * 0.7152 + rgba[i + 2] as f64 * 0.0722
    };

    let mut refined = [Point { x: 0.0, y: 0.0 }; 4];
    for (idx, pt) in approx_quad.iter().enumerate() {
        let cx0 = (pt.x * width as f64).round() as isize;
        let cy0 = (pt.y * height as f64).round() as isize;
        let x0 = (cx0 - win_x).max(0);
        let x1 = (cx0 + win_x).min(max_x);
        let y0 = (cy0 - win_y).max(0);
        let y1 = (cy0 + win_y).min(max_y);

        scratch.samples.clear();
        let mut y = y0;
        while y <= y1 {
            let mut x = x0;
            while x <= x1 {
                scratch.samples.push(gray_at(x as usize, y as usize));
                x += 2;
            }
            y += 2;
        }
        if scratch.samples.is_empty() {
            return None;
        }
        scratch
            .samples
            .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let len = scratch.samples.len();
        let dark = scratch.samples[(len as f64 * 0.05).floor() as usize];
        let light = scratch.samples[(len as f64 * 0.75).floor() as usize];
        if light - dark < 45.0 {
            return None;
        }
        let mid = dark + (light - dark) * 0.42;

        let iy0 = (cy0 - inner_y).max(0);
        let iy1 = (cy0 + inner_y).min(max_y);
        let ix0 = (cx0 - inner_x).max(0);
        let ix1 = (cx0 + inner_x).min(max_x);
        let mut sum_w = 0.0_f64;
        let mut sum_x = 0.0_f64;
        let mut sum_y = 0.0_f64;
        for py in iy0..=iy1 {
            for px in ix0..=ix1 {
                let w = mid - gray_at(px as usize, py as usize);
                if w > 0.0 {
                    sum_w += w;
                    sum_x += px as f64 * w;
                    sum_y += py as f64 * w;
                }
            }
        }
        if sum_w <= 0.0 {
            return None;
        }
        refined[idx] = Point {
            x: sum_x / sum_w / width as f64,
            y: sum_y / sum_w / height as f64,
        };
    }

    if valid_quad(&refined) {
        Some(refined)
    } else {
        Some(approx_quad)
    }
}
