import {
  polygonArea,
  validQuad,
  type Point,
  type Quad,
} from "./camera-geometry";
import { fillPercentage } from "./detect-bubbles";
import {
  rasterRegion,
  readLockedQr,
  qrAlignmentError,
  type Raster,
} from "./scan-qr";
import type { LockedScanTemplate } from "@/types/scan";
import { resolveGeometry } from "./generate-template";

const minSourcePixelsPerMm = 3.2;
const fiducialInsetMm = 7.5;

function pixelSideLengths(quad: Quad, width: number, height: number) {
  return quad.map((point, index) => {
    const next = quad[(index + 1) % 4];
    return Math.hypot((point.x - next.x) * width, (point.y - next.y) * height);
  });
}

/** Conservative capture gates, not an accuracy certification. Recalibrate
 * against physical paper/device images before changing these thresholds. */
export function captureGeometry(
  quad: Quad,
  width: number,
  height: number,
  single: boolean,
  portraitA4 = false,
) {
  if (
    !validQuad(quad) ||
    quad.some((p) => p.x < 0.015 || p.y < 0.015 || p.x > 0.985 || p.y > 0.985)
  )
    return "ให้เห็นขอบกระดาษครบทั้ง 4 มุม";
  if (polygonArea(quad) < 0.28) return "ขยับกล้องให้ใกล้กระดาษขึ้น";
  const sides = pixelSideLengths(quad, width, height);
  const ratio = (sides[0] + sides[2]) / (sides[1] + sides[3]);
  const paperWidth = single ? (portraitA4 ? 210 : 148.5) : 297;
  const paperHeight = single && portraitA4 ? 297 : 210;
  const expected = paperWidth / paperHeight;
  if (
    Math.max(
      sides[0] / sides[2],
      sides[2] / sides[0],
      sides[1] / sides[3],
      sides[3] / sides[1],
    ) > 1.6 ||
    Math.abs(ratio / expected - 1) > 0.3
  )
    return "ถือกล้องให้ขนานกระดาษ และเลือกขนาดกระดาษให้ตรง";
  if (
    Math.min(sides[0], sides[2]) / paperWidth < minSourcePixelsPerMm ||
    Math.min(sides[1], sides[3]) / paperHeight < minSourcePixelsPerMm
  )
    return "ขยับใกล้ขึ้น ภาพยังละเอียดไม่พอ";
  return null;
}

/** Check physical detail before stretching the camera sample to template pixels. */
export function fiducialSourceResolutionError(
  quad: Quad,
  width: number,
  height: number,
  sheetWidth: number,
  sheetHeight: number,
) {
  const [top, right, bottom, left] = pixelSideLengths(quad, width, height);
  if (
    Math.min(top, bottom) / (sheetWidth - 2 * fiducialInsetMm) <
      minSourcePixelsPerMm ||
    Math.min(left, right) / (sheetHeight - 2 * fiducialInsetMm) <
      minSourcePixelsPerMm
  )
    return "ขยับกล้องให้ใกล้ขึ้น เพื่อให้เห็นวงฝนชัด";
  return null;
}

export function luminanceQuality(
  image: Raster,
  top = 0,
  bottom = image.height,
  left = 0,
  right = image.width,
) {
  const gray = (x: number, y: number) => {
    const i = (y * image.width + x) * 4;
    return (
      image.data[i] * 0.2126 +
      image.data[i + 1] * 0.7152 +
      image.data[i + 2] * 0.0722
    );
  };
  let count = 0,
    light = 0,
    sum = 0,
    squares = 0,
    ink = 0;
  for (
    let y = Math.max(2, Math.floor(top));
    y < Math.min(image.height - 2, bottom);
    y += 3
  )
    for (
      let x = Math.max(2, Math.floor(left));
      x < Math.min(image.width - 2, right);
      x += 3
    ) {
      const value = gray(x, y);
      const laplacian =
        gray(x - 1, y) +
        gray(x + 1, y) +
        gray(x, y - 1) +
        gray(x, y + 1) -
        4 * value;
      light += value;
      sum += laplacian;
      squares += laplacian * laplacian;
      if (value < 155) ink++;
      count++;
    }
  return {
    brightness: count ? light / count : 0,
    sharpness: count ? squares / count - (sum / count) ** 2 : 0,
    ink: count ? ink / count : 0,
  };
}

export function assessPaperQuality(
  image: Raster,
  template: LockedScanTemplate,
  single: boolean,
) {
  const g = resolveGeometry(template.layout_json);
  const leaves =
    !single && g.sheetsPerPage === 2
      ? [
          rasterRegion(image, 0, Math.floor(image.width / 2)),
          rasterRegion(
            image,
            Math.floor(image.width / 2),
            image.width - Math.floor(image.width / 2),
          ),
        ]
      : [image];
  let printed = 0;
  for (const leaf of leaves) {
    const quality = luminanceQuality(leaf);
    // Last odd two-up print may leave the other half entirely blank.
    if (leaves.length === 2 && quality.ink < 0.005) continue;
    printed++;
    if (quality.brightness < 145) return "เพิ่มแสงและหลีกเลี่ยงเงาบนกระดาษ";
    const qr = readLockedQr(leaf, template);
    if (qr?.token !== template.set_token)
      return "ให้ QR ชัด และหลีกเลี่ยงแสงสะท้อน";
    const alignment = qrAlignmentError(leaf, template, qr);
    if (alignment) return alignment;
    const sx = leaf.width / g.sheetWidth,
      sy = leaf.height / g.sheetHeight;
    for (const { x, y } of g.markers)
      if (
        fillPercentage(
          leaf,
          (x + 1.5) * sx,
          (y + 1.5) * sy,
          0.65 * Math.min(sx, sy),
        ) < 55
      )
        return "ให้เห็นจุดดำครบ หลีกเลี่ยงเงาและแสงสะท้อน";
    // Only the locked answer field can establish answer detail. Printed IDs,
    // QR and the new fill examples must never make blurred answers look sharp.
    const centers = template.omr_json.centersMm.answers;
    const answers = luminanceQuality(
      leaf,
      (Math.min(...centers.map((b) => b.y)) - 3) * sy,
      (Math.max(...centers.map((b) => b.y)) + 3) * sy,
      (Math.min(...centers.map((b) => b.x)) - 3) * sx,
      (Math.max(...centers.map((b) => b.x)) + 3) * sx,
    );
    if (answers.sharpness < 35 || answers.ink < 0.002)
      return "ภาพคำตอบยังไม่ชัด ถือให้นิ่งหรือถ่ายใหม่";

    // The printed circles establish sharpness independently in each ID column.
    // A clear but blank or multiply-marked ID can still go to teacher review.
    const padding = g.bubbleRadius + 0.5;
    for (let digit = 0; digit < 5; digit++) {
      const x = g.idStart.x + digit * g.idStepX;
      const column = luminanceQuality(
        leaf,
        (g.idStart.y - padding) * sy,
        (g.idStart.y + 9 * g.idStepY + padding) * sy,
        (x - padding) * sx,
        (x + padding) * sx,
      );
      if (column.sharpness < 35 || column.ink < 0.002)
        return "ภาพรหัสนักเรียนยังไม่ชัด ถือให้นิ่งหรือถ่ายใหม่";
    }
  }
  return printed ? null : "ยังไม่พบกระดาษคำตอบ";
}

export function assessCanvasPaperQuality(
  canvas: HTMLCanvasElement,
  template: LockedScanTemplate,
  single: boolean,
) {
  const ctx = canvas.getContext("2d");
  return ctx
    ? assessPaperQuality(
        ctx.getImageData(0, 0, canvas.width, canvas.height),
        template,
        single,
      )
    : "อ่านภาพหลังปรับมุมไม่ได้";
}

export function advanceCaptureStability(
  previous: number,
  movement: number,
  eligible: boolean,
) {
  return eligible && movement < 0.016 ? Math.min(5, previous + 1) : 0;
}

function findCornerMarker(
  leaf: Raster,
  idealX: number,
  idealY: number,
  sx: number,
  sy: number,
  sheetWidth: number,
  sheetHeight: number,
  index: number,
): { x: number; y: number } | null {
  const isRight = index === 1 || index === 3;
  const isBottom = index === 2 || index === 3;
  const minX = Math.max(2, Math.floor((isRight ? sheetWidth - 20 : 2) * sx));
  const maxX = Math.min(
    leaf.width - 3,
    Math.ceil((isRight ? sheetWidth - 2 : 20) * sx),
  );
  const minY = Math.max(2, Math.floor((isBottom ? sheetHeight - 22 : 2) * sy));
  const maxY = Math.min(
    leaf.height - 3,
    Math.ceil((isBottom ? sheetHeight - 2 : 22) * sy),
  );
  if (minX >= maxX || minY >= maxY) return null;

  const padX = Math.ceil(3.2 * sx),
    padY = Math.ceil(3.2 * sy);
  const rx0 = Math.max(0, minX - padX),
    ry0 = Math.max(0, minY - padY);
  const rx1 = Math.min(leaf.width - 1, maxX + padX),
    ry1 = Math.min(leaf.height - 1, maxY + padY);
  const rw = rx1 - rx0 + 1,
    rh = ry1 - ry0 + 1;
  const stride = rw + 1;
  const integral = new Float64Array(stride * (rh + 1));

  const grayAt = (px: number, py: number) => {
    const i = (py * leaf.width + px) * 4;
    return (
      leaf.data[i] * 0.2126 +
      leaf.data[i + 1] * 0.7152 +
      leaf.data[i + 2] * 0.0722
    );
  };
  for (let y = 0; y < rh; y++) {
    let rowSum = 0;
    for (let x = 0; x < rw; x++) {
      rowSum += grayAt(rx0 + x, ry0 + y);
      integral[(y + 1) * stride + (x + 1)] =
        integral[y * stride + (x + 1)] + rowSum;
    }
  }
  const boxMean = (x0: number, y0: number, x1: number, y1: number) => {
    const ax0 = Math.max(rx0, x0) - rx0,
      ay0 = Math.max(ry0, y0) - ry0;
    const ax1 = Math.min(rx1, x1) - rx0,
      ay1 = Math.min(ry1, y1) - ry0;
    if (ax1 < ax0 || ay1 < ay0) return { mean: 0, area: 0 };
    const area = (ax1 - ax0 + 1) * (ay1 - ay0 + 1);
    const sum =
      integral[(ay1 + 1) * stride + (ax1 + 1)] -
      integral[ay0 * stride + (ax1 + 1)] -
      integral[(ay1 + 1) * stride + ax0] +
      integral[ay0 * stride + ax0];
    return { mean: sum / area, area };
  };

  const rcx = Math.max(2, Math.round(1.1 * sx)),
    rcy = Math.max(2, Math.round(1.1 * sy));
  const mix = Math.max(rcx + 2, Math.round(1.85 * sx)),
    miy = Math.max(rcy + 2, Math.round(1.85 * sy));
  const mox = Math.max(mix + 2, Math.round(2.95 * sx)),
    moy = Math.max(miy + 2, Math.round(2.95 * sy));

  let bestScore = -Infinity,
    bestX = -1,
    bestY = -1,
    bestCore = 0,
    bestMoat = 255;

  for (let cy = minY; cy <= maxY; cy++) {
    for (let cx = minX; cx <= maxX; cx++) {
      const core = boxMean(cx - rcx, cy - rcy, cx + rcx, cy + rcy);
      if (core.area < 9 || core.mean > 145) continue;
      const strips = [
        boxMean(cx - mix, cy - moy, cx + mix, cy - miy),
        boxMean(cx - mix, cy + miy, cx + mix, cy + moy),
        boxMean(cx - mox, cy - miy, cx - mix, cy + miy),
        boxMean(cx + mix, cy - miy, cx + mox, cy + miy),
      ].filter((s) => s.area >= 6);
      if (strips.length < 2) continue;
      if (strips.some((s) => s.mean - core.mean < 32)) continue;
      const moatMean =
        strips.reduce((acc, s) => acc + s.mean * s.area, 0) /
        strips.reduce((acc, s) => acc + s.area, 0);
      const contrast = moatMean - core.mean;
      if (contrast < 45) continue;
      const distMm = Math.hypot((cx - idealX) / sx, (cy - idealY) / sy);
      const score = contrast - distMm * 2;
      if (score > bestScore) {
        bestScore = score;
        bestX = cx;
        bestY = cy;
        bestCore = core.mean;
        bestMoat = moatMean;
      }
    }
  }
  if (bestX < 0) return null;

  const mid = (bestCore + bestMoat) / 2;
  const wx = Math.ceil(1.9 * sx),
    wy = Math.ceil(1.9 * sy);
  let sumW = 0,
    sumX = 0,
    sumY = 0;
  for (
    let py = Math.max(0, bestY - wy);
    py <= Math.min(leaf.height - 1, bestY + wy);
    py++
  ) {
    for (
      let px = Math.max(0, bestX - wx);
      px <= Math.min(leaf.width - 1, bestX + wx);
      px++
    ) {
      const w = Math.max(0, mid - grayAt(px, py));
      if (w > 0) {
        sumW += w;
        sumX += px * w;
        sumY += py * w;
      }
    }
  }
  if (sumW <= 0) return null;
  const cx = sumX / sumW,
    cy = sumY / sumW;
  if (fillPercentage(leaf, cx, cy, 0.65 * Math.min(sx, sy)) < 55) return null;
  return { x: cx, y: cy };
}

function alignLeafMarkers(
  leaf: Raster,
  sheetWidth: number,
  sheetHeight: number,
  markers: { x: number; y: number }[],
): Raster | null {
  const sx = leaf.width / sheetWidth,
    sy = leaf.height / sheetHeight,
    scale = Math.min(sx, sy);
  if (scale < 3.2 || markers.length !== 4) return null;
  const ideal = markers.map((m) => ({
    x: (m.x + 1.5) * sx,
    y: (m.y + 1.5) * sy,
  }));
  const found: { x: number; y: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const pt = findCornerMarker(
      leaf,
      ideal[i].x,
      ideal[i].y,
      sx,
      sy,
      sheetWidth,
      sheetHeight,
      i,
    );
    if (!pt) return null;
    found.push(pt);
  }
  const [tl, tr, bl, br] = found;
  const spanX = ideal[1].x - ideal[0].x,
    spanY = ideal[2].y - ideal[0].y;
  if (
    spanX <= 0 ||
    spanY <= 0 ||
    Math.abs((tr.x - tl.x) / spanX - 1) > 0.12 ||
    Math.abs((br.x - bl.x) / spanX - 1) > 0.12 ||
    Math.abs((bl.y - tl.y) / spanY - 1) > 0.12 ||
    Math.abs((br.y - tr.y) / spanY - 1) > 0.12 ||
    Math.abs(tl.x - bl.x) > 10 * sx ||
    Math.abs(tr.x - br.x) > 10 * sx ||
    Math.abs(tr.y - tl.y) > 10 * sy ||
    Math.abs(br.y - bl.y) > 10 * sy
  )
    return null;

  const maxShift = Math.max(
    ...found.map((p, i) => Math.hypot(p.x - ideal[i].x, p.y - ideal[i].y)),
  );
  if (maxShift <= 0.6) return null;

  // Clockwise quad: [TL, TR, BR, BL]
  const [p0, p1, p2, p3] = [tl, tr, br, bl];
  const dx1 = p1.x - p2.x,
    dx2 = p3.x - p2.x,
    dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y,
    dy2 = p3.y - p2.y,
    dy3 = p0.y - p1.y + p2.y - p3.y;
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-8) return null;
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    h = (dx1 * dy3 - dx3 * dy1) / det;
  const a = p1.x - p0.x + g * p1.x,
    b = p3.x - p0.x + h * p3.x,
    c = p0.x;
  const d = p1.y - p0.y + g * p1.y,
    e = p3.y - p0.y + h * p3.y,
    f = p0.y;

  const x0 = ideal[0].x,
    y0 = ideal[0].y;
  const out = new Uint8ClampedArray(leaf.width * leaf.height * 4);
  const wMax = leaf.width - 1,
    hMax = leaf.height - 1;

  for (let y = 0; y < leaf.height; y++) {
    const v = (y - y0) / spanY;
    for (let x = 0; x < leaf.width; x++) {
      const u = (x - x0) / spanX;
      const denom = g * u + h * v + 1;
      const idx = (y * leaf.width + x) * 4;
      if (denom <= 1e-6) {
        out[idx] = out[idx + 1] = out[idx + 2] = out[idx + 3] = 255;
        continue;
      }
      const srcX = (a * u + b * v + c) / denom;
      const srcY = (d * u + e * v + f) / denom;
      if (srcX < 0 || srcY < 0 || srcX > wMax || srcY > hMax) {
        out[idx] = out[idx + 1] = out[idx + 2] = out[idx + 3] = 255;
        continue;
      }
      const ix = Math.floor(srcX),
        iy = Math.floor(srcY);
      const ix1 = Math.min(ix + 1, wMax),
        iy1 = Math.min(iy + 1, hMax);
      const fx = srcX - ix,
        fy = srcY - iy;
      const w00 = (1 - fx) * (1 - fy),
        w10 = fx * (1 - fy),
        w01 = (1 - fx) * fy,
        w11 = fx * fy;
      const p00 = (iy * leaf.width + ix) * 4,
        p10 = (iy * leaf.width + ix1) * 4,
        p01 = (iy1 * leaf.width + ix) * 4,
        p11 = (iy1 * leaf.width + ix1) * 4;
      out[idx] =
        leaf.data[p00] * w00 +
        leaf.data[p10] * w10 +
        leaf.data[p01] * w01 +
        leaf.data[p11] * w11;
      out[idx + 1] =
        leaf.data[p00 + 1] * w00 +
        leaf.data[p10 + 1] * w10 +
        leaf.data[p01 + 1] * w01 +
        leaf.data[p11 + 1] * w11;
      out[idx + 2] =
        leaf.data[p00 + 2] * w00 +
        leaf.data[p10 + 2] * w10 +
        leaf.data[p01 + 2] * w01 +
        leaf.data[p11 + 2] * w11;
      out[idx + 3] = 255;
    }
  }
  const aligned: Raster = { width: leaf.width, height: leaf.height, data: out };
  for (const pt of ideal) {
    if (fillPercentage(aligned, pt.x, pt.y, 0.65 * scale) < 65) return null;
  }
  return aligned;
}

/** Sub-millimeter fiducial refinement using the 4 printed corner squares.
 * Leaves already-aligned or missing-marker images untouched. */
export function alignRasterMarkers(
  image: Raster,
  template: LockedScanTemplate,
  single: boolean,
): { raster: Raster; aligned: boolean } {
  const g = resolveGeometry(template.layout_json);
  if (!single && g.sheetsPerPage === 2) {
    const half = Math.floor(image.width / 2);
    const left = rasterRegion(image, 0, half);
    const right = rasterRegion(image, half, image.width - half);
    const alignedLeft =
      luminanceQuality(left).ink >= 0.005
        ? alignLeafMarkers(left, g.sheetWidth, g.sheetHeight, g.markers)
        : null;
    const alignedRight =
      luminanceQuality(right).ink >= 0.005
        ? alignLeafMarkers(right, g.sheetWidth, g.sheetHeight, g.markers)
        : null;
    if (!alignedLeft && !alignedRight) return { raster: image, aligned: false };
    const finalLeft = alignedLeft ?? left;
    const finalRight = alignedRight ?? right;
    const data = new Uint8ClampedArray(image.width * image.height * 4);
    for (let y = 0; y < image.height; y++) {
      data.set(
        finalLeft.data.subarray(
          y * finalLeft.width * 4,
          (y + 1) * finalLeft.width * 4,
        ),
        y * image.width * 4,
      );
      data.set(
        finalRight.data.subarray(
          y * finalRight.width * 4,
          (y + 1) * finalRight.width * 4,
        ),
        (y * image.width + half) * 4,
      );
    }
    return {
      raster: { width: image.width, height: image.height, data },
      aligned: true,
    };
  }
  const aligned = alignLeafMarkers(
    image,
    g.sheetWidth,
    g.sheetHeight,
    g.markers,
  );
  return aligned
    ? { raster: aligned, aligned: true }
    : { raster: image, aligned: false };
}

export function alignCanvasMarkers(
  canvas: HTMLCanvasElement,
  template: LockedScanTemplate,
  single: boolean,
): HTMLCanvasElement {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height) return canvas;
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { raster, aligned } = alignRasterMarkers(
    { width: canvas.width, height: canvas.height, data: pixels.data },
    template,
    single,
  );
  if (aligned) {
    const out = ctx.createImageData(canvas.width, canvas.height);
    out.data.set(raster.data);
    ctx.putImageData(out, 0, 0);
  }
  return canvas;
}

export type NormRect = { x: number; y: number; width: number; height: number };

/** Fixed ZipGrade-style 4-corner alignment zones (clockwise: TL, TR, BR, BL). */
export function fiducialTargetZones(
  width: number,
  height: number,
  single: boolean,
) {
  const safeW = Math.max(1, width),
    safeH = Math.max(1, height);
  const sheetAspect = single ? 148.5 / 210 : 297 / 210;
  const frameAspect = safeW / safeH;
  const gw =
    frameAspect > sheetAspect ? (sheetAspect / frameAspect) * 0.8 : 0.86;
  const gh =
    frameAspect > sheetAspect ? 0.86 : (frameAspect / sheetAspect) * 0.8;
  const gx0 = (1 - gw) / 2,
    gx1 = (1 + gw) / 2;
  const gy0 = (1 - gh) / 2,
    gy1 = (1 + gh) / 2;

  const clampRect = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): NormRect => {
    const ax0 = Math.max(0.002, Math.min(0.95, x0));
    const ay0 = Math.max(0.002, Math.min(0.95, y0));
    const ax1 = Math.max(ax0 + 0.04, Math.min(0.998, x1));
    const ay1 = Math.max(ay0 + 0.04, Math.min(0.998, y1));
    return { x: ax0, y: ay0, width: ax1 - ax0, height: ay1 - ay0 };
  };

  // Generous visual target brackets centered near the 4 corner fiducials.
  const displayBoxes: [NormRect, NormRect, NormRect, NormRect] = [
    clampRect(
      gx0 - 0.03 * gw,
      gy0 - 0.025 * gh,
      gx0 + 0.21 * gw,
      gy0 + 0.17 * gh,
    ),
    clampRect(
      gx1 - 0.21 * gw,
      gy0 - 0.025 * gh,
      gx1 + 0.03 * gw,
      gy0 + 0.17 * gh,
    ),
    clampRect(
      gx1 - 0.21 * gw,
      gy1 - 0.17 * gh,
      gx1 + 0.03 * gw,
      gy1 + 0.025 * gh,
    ),
    clampRect(
      gx0 - 0.03 * gw,
      gy1 - 0.17 * gh,
      gx0 + 0.21 * gw,
      gy1 + 0.025 * gh,
    ),
  ];

  // Wide search tolerance covering full-bleed screenshots (99%), zoomed-out shots (~48%), and hand tilt.
  const searchBoxes: [NormRect, NormRect, NormRect, NormRect] = [
    clampRect(0.002, 0.002, gx0 + 0.36 * gw, gy0 + 0.3 * gh),
    clampRect(gx1 - 0.36 * gw, 0.002, 0.998, gy0 + 0.3 * gh),
    clampRect(gx1 - 0.36 * gw, gy1 - 0.3 * gh, 0.998, 0.998),
    clampRect(0.002, gy1 - 0.3 * gh, gx0 + 0.36 * gw, 0.998),
  ];

  const qrGuide: NormRect = single
    ? {
        x: gx0 + 0.72 * gw,
        y: gy0 + 0.13 * gh,
        width: 0.2 * gw,
        height: 0.14 * gh,
      }
    : {
        x: gx0 + 0.85 * gw,
        y: gy0 + 0.13 * gh,
        width: 0.1 * gw,
        height: 0.14 * gh,
      };

  return {
    guide: { x: gx0, y: gy0, width: gw, height: gh },
    qrGuide,
    displayBoxes,
    searchBoxes,
  };
}

function findLiveFiducialInZone(
  image: Raster,
  zone: NormRect,
  cornerIndex: number,
  expectedSheetHeightPx: number,
): { x: number; y: number; size: number } | null {
  const imgW = image.width,
    imgH = image.height,
    data = image.data;
  const rx0 = Math.max(0, Math.floor(zone.x * imgW)),
    ry0 = Math.max(0, Math.floor(zone.y * imgH));
  const rx1 = Math.min(
      imgW - 1,
      Math.ceil((zone.x + zone.width) * imgW),
    ),
    ry1 = Math.min(
      imgH - 1,
      Math.ceil((zone.y + zone.height) * imgH),
    );
  const rw = rx1 - rx0 + 1,
    rh = ry1 - ry0 + 1;
  if (rw < 16 || rh < 16) return null;

  const stride = rw + 1;
  const gray = new Float32Array(rw * rh);
  const integral = new Float64Array(stride * (rh + 1));
  for (let y = 0; y < rh; y++) {
    let rowSum = 0;
    const srcRow = (ry0 + y) * imgW + rx0;
    const gRow = y * rw;
    const prevRow = y * stride;
    const currRow = (y + 1) * stride;
    for (let x = 0; x < rw; x++) {
      const i = (srcRow + x) * 4;
      const g =
        data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722;
      gray[gRow + x] = g;
      rowSum += g;
      integral[currRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }
  const boxMeanOnly = (x0: number, y0: number, x1: number, y1: number) => {
    const ax0 = (x0 < rx0 ? rx0 : x0) - rx0,
      ay0 = (y0 < ry0 ? ry0 : y0) - ry0;
    const ax1 = (x1 > rx1 ? rx1 : x1) - rx0,
      ay1 = (y1 > ry1 ? ry1 : y1) - ry0;
    if (ax1 < ax0 || ay1 < ay0) return 0;
    const area = (ax1 - ax0 + 1) * (ay1 - ay0 + 1);
    const sum =
      integral[(ay1 + 1) * stride + (ax1 + 1)] -
      integral[ay0 * stride + (ax1 + 1)] -
      integral[(ay1 + 1) * stride + ax0] +
      integral[ay0 * stride + ax0];
    return sum / area;
  };

  const mmPx = Math.max(2, expectedSheetHeightPx / 245);
  const radii = [
    ...new Set([
      Math.max(2, Math.round(mmPx * 0.55)),
      Math.max(2, Math.round(mmPx * 0.8)),
      Math.max(3, Math.round(mmPx * 1.1)),
      Math.max(4, Math.round(mmPx * 1.45)),
      Math.max(5, Math.round(mmPx * 1.85)),
    ]),
  ];
  const step = Math.max(1, Math.floor(radii[0] / 2));

  let bestScore = -Infinity,
    bestX = -1,
    bestY = -1,
    bestMid = 150,
    bestSpan = 6;

  // Reusable strip bounds avoid per-pixel array/object allocations in the hot loop.
  const sx0 = new Int32Array(4);
  const sy0 = new Int32Array(4);
  const sx1 = new Int32Array(4);
  const sy1 = new Int32Array(4);

  for (let ri = 0; ri < radii.length; ri++) {
    const r = radii[ri];
    const mix = Math.max(r + 2, Math.round(r * 1.85));
    const mox = Math.max(mix + 2, Math.round(r * 3.1));
    const minX = rx0 + r,
      maxX = rx1 - r;
    const minY = ry0 + r,
      maxY = ry1 - r;
    const limit = Math.ceil(r * 3.6);
    const minSpan = r * 1.4;
    const maxSpan = r * 3.5;

    for (let cy = minY; cy <= maxY; cy += step) {
      const ly = cy - ry0;
      const gRow = ly * rw;
      for (let cx = minX; cx <= maxX; cx += step) {
        const lx = cx - rx0;
        if (gray[gRow + lx] > 150) continue;

        const cax0 = lx - r,
          cay0 = ly - r;
        const cax1 = lx + r,
          cay1 = ly + r;
        const coreArea = (cax1 - cax0 + 1) * (cay1 - cay0 + 1);
        if (coreArea < 9) continue;
        const coreSum =
          integral[(cay1 + 1) * stride + (cax1 + 1)] -
          integral[cay0 * stride + (cax1 + 1)] -
          integral[(cay1 + 1) * stride + cax0] +
          integral[cay0 * stride + cax0];
        const coreMean = coreSum / coreArea;
        if (coreMean > 142) continue;

        // Reject hollow frames/digits/rings: all 4 sub-quadrants must be dark.
        if (
          boxMeanOnly(cx - r, cy - r, cx, cy) > 158 ||
          boxMeanOnly(cx, cy - r, cx + r, cy) > 158 ||
          boxMeanOnly(cx - r, cy, cx, cy + r) > 158 ||
          boxMeanOnly(cx, cy, cx + r, cy + r) > 158
        )
          continue;

        sx0[0] = cx - mix;
        sy0[0] = cy - mox;
        sx1[0] = cx + mix;
        sy1[0] = cy - mix;
        sx0[1] = cx - mix;
        sy0[1] = cy + mix;
        sx1[1] = cx + mix;
        sy1[1] = cy + mox;
        sx0[2] = cx - mox;
        sy0[2] = cy - mix;
        sx1[2] = cx - mix;
        sy1[2] = cy + mix;
        sx0[3] = cx + mix;
        sy0[3] = cy - mix;
        sx1[3] = cx + mox;
        sy1[3] = cy + mix;

        let validStrips = 0,
          moatWeighted = 0,
          moatArea = 0,
          stripOk = true;
        for (let s = 0; s < 4; s++) {
          const x0 = sx0[s],
            y0 = sy0[s],
            x1 = sx1[s],
            y1 = sy1[s];
          const ax0 = (x0 < rx0 ? rx0 : x0) - rx0,
            ay0 = (y0 < ry0 ? ry0 : y0) - ry0;
          const ax1 = (x1 > rx1 ? rx1 : x1) - rx0,
            ay1 = (y1 > ry1 ? ry1 : y1) - ry0;
          if (ax1 < ax0 || ay1 < ay0) continue;
          const area = (ax1 - ax0 + 1) * (ay1 - ay0 + 1);
          if (area < 6) continue;
          const sum =
            integral[(ay1 + 1) * stride + (ax1 + 1)] -
            integral[ay0 * stride + (ax1 + 1)] -
            integral[(ay1 + 1) * stride + ax0] +
            integral[ay0 * stride + ax0];
          const mean = sum / area;
          if (mean < 85 || mean - coreMean < 34) {
            stripOk = false;
            break;
          }
          validStrips++;
          moatWeighted += sum;
          moatArea += area;
        }
        if (!stripOk || validStrips < 2) continue;

        const moatMean = moatWeighted / moatArea;
        const contrast = moatMean - coreMean;
        if (contrast < 42) continue;

        const mid = (coreMean + moatMean) * 0.5;
        let rl = 0,
          rr = 0,
          ru = 0,
          rd = 0;
        while (rl <= limit && lx - rl >= 0 && gray[gRow + lx - rl] < mid) rl++;
        while (rr <= limit && lx + rr < rw && gray[gRow + lx + rr] < mid) rr++;
        while (ru <= limit && ly - ru >= 0 && gray[(ly - ru) * rw + lx] < mid)
          ru++;
        while (rd <= limit && ly + rd < rh && gray[(ly + rd) * rw + lx] < mid)
          rd++;
        const spanX = rl + rr - 1,
          spanY = ru + rd - 1;
        if (
          spanX < minSpan ||
          spanX > maxSpan ||
          spanY < minSpan ||
          spanY > maxSpan ||
          spanX > spanY * 1.55 ||
          spanY > spanX * 1.55
        )
          continue;

        // Clockwise corner extremity bias: 0=TL, 1=TR, 2=BR, 3=BL
        const nx = lx / rw,
          ny = ly / rh;
        const extremity =
          cornerIndex === 0
            ? 2 - nx - ny
            : cornerIndex === 1
              ? 1 + nx - ny
              : cornerIndex === 2
                ? nx + ny
                : 1 - nx + ny;
        const score = contrast + extremity * 26;
        if (score > bestScore) {
          bestScore = score;
          bestX = cx;
          bestY = cy;
          bestMid = mid;
          bestSpan = (spanX + spanY) * 0.5;
        }
      }
    }
  }
  if (bestX < 0) return null;

  const win = Math.max(3, Math.ceil(bestSpan * 0.75));
  let sumW = 0,
    sumX = 0,
    sumY = 0;
  const py0 = Math.max(ry0, bestY - win),
    py1 = Math.min(ry1, bestY + win);
  const px0 = Math.max(rx0, bestX - win),
    px1 = Math.min(rx1, bestX + win);
  for (let py = py0; py <= py1; py++) {
    const gRow = (py - ry0) * rw;
    for (let px = px0; px <= px1; px++) {
      const w = bestMid - gray[gRow + (px - rx0)];
      if (w > 0) {
        sumW += w;
        sumX += px * w;
        sumY += py * w;
      }
    }
  }
  if (sumW <= 0) return null;
  return {
    x: sumX / sumW / imgW,
    y: sumY / sumW / imgH,
    size: bestSpan,
  };
}

/** Locates all 4 corner fiducial squares on a live camera frame (clockwise: TL, TR, BR, BL). */
export function detectLiveFiducials(image: Raster, single: boolean) {
  const zones = fiducialTargetZones(image.width, image.height, single);
  const expectedSheetHeightPx = zones.guide.height * image.height;
  const found = zones.searchBoxes.map((zone, i) =>
    findLiveFiducialInZone(image, zone, i, expectedSheetHeightPx),
  ) as [
    { x: number; y: number; size: number } | null,
    { x: number; y: number; size: number } | null,
    { x: number; y: number; size: number } | null,
    { x: number; y: number; size: number } | null,
  ];
  const corners = found.map((f) => (f ? { x: f.x, y: f.y } : null)) as [
    Point | null,
    Point | null,
    Point | null,
    Point | null,
  ];
  const locked = found.map(Boolean) as [boolean, boolean, boolean, boolean];
  const count = locked.filter(Boolean).length;
  if (count < 4) return { corners, locked, count, quad: null, zones };

  const [tl, tr, br, bl] = found as [
    { x: number; y: number; size: number },
    { x: number; y: number; size: number },
    { x: number; y: number; size: number },
    { x: number; y: number; size: number },
  ];
  const quad: Quad = [
    { x: tl.x, y: tl.y },
    { x: tr.x, y: tr.y },
    { x: br.x, y: br.y },
    { x: bl.x, y: bl.y },
  ];
  if (!validQuad(quad) || polygonArea(quad) < 0.1)
    return { corners, locked, count, quad: null, zones };

  const sizes = [tl.size, tr.size, br.size, bl.size];
  if (Math.max(...sizes) / Math.max(1, Math.min(...sizes)) > 2.4)
    return { corners, locked, count, quad: null, zones };

  const topW = Math.hypot(
    (tr.x - tl.x) * image.width,
    (tr.y - tl.y) * image.height,
  );
  const botW = Math.hypot(
    (br.x - bl.x) * image.width,
    (br.y - bl.y) * image.height,
  );
  const rightH = Math.hypot(
    (br.x - tr.x) * image.width,
    (br.y - tr.y) * image.height,
  );
  const leftH = Math.hypot(
    (bl.x - tl.x) * image.width,
    (bl.y - tl.y) * image.height,
  );
  const angle = Math.atan2(
    (tr.y - tl.y) * image.height,
    (tr.x - tl.x) * image.width,
  );
  const ratio = (topW + botW) / Math.max(1, leftH + rightH);
  const ratioOk = single
    ? ratio >= 0.45 && ratio <= 0.96
    : ratio >= 1.05 && ratio <= 1.92;
  const perspectiveOk =
    Math.max(topW / botW, botW / topW, leftH / rightH, rightH / leftH) <= 1.65;
  if (!ratioOk || !perspectiveOk || Math.abs(angle) > 0.46)
    return { corners, locked, count, quad: null, zones };

  return { corners, locked, count, quad, zones };
}

/** Extrapolates outer paper corners (0..W, 0..H) from 4 fiducial centers. */
export function extrapolateSheetQuadFromFiducials(
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
): Quad | null {
  const [p0, p1, p2, p3] = markerQuad;
  const dx1 = p1.x - p2.x,
    dx2 = p3.x - p2.x,
    dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y,
    dy2 = p3.y - p2.y,
    dy3 = p0.y - p1.y + p2.y - p3.y;
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-8) return null;
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    h = (dx1 * dy3 - dx3 * dy1) / det;
  const a = p1.x - p0.x + g * p1.x,
    b = p3.x - p0.x + h * p3.x,
    c = p0.x;
  const d = p1.y - p0.y + g * p1.y,
    e = p3.y - p0.y + h * p3.y,
    f = p0.y;
  const spanX = sheetWidth - 2 * fiducialInsetMm,
    spanY = sheetHeight - 2 * fiducialInsetMm;
  const map = (mx: number, my: number): Point => {
    const u = (mx - fiducialInsetMm) / spanX,
      v = (my - fiducialInsetMm) / spanY;
    const w = g * u + h * v + 1;
    return {
      x: Math.max(0, Math.min(1, (a * u + b * v + c) / w)),
      y: Math.max(0, Math.min(1, (d * u + e * v + f) / w)),
    };
  };
  const outer: Quad = [
    map(0, 0),
    map(sheetWidth, 0),
    map(sheetWidth, sheetHeight),
    map(0, sheetHeight),
  ];
  return validQuad(outer) ? outer : null;
}

/** Refines normalized fiducial centers on the full-resolution frame before warping. */
export function refineFiducialsOnRaster(
  image: Raster,
  approxQuad: Quad,
): Quad | null {
  const refined: Point[] = [];
  const spanX = Math.min(
    Math.hypot(
      (approxQuad[1].x - approxQuad[0].x) * image.width,
      (approxQuad[1].y - approxQuad[0].y) * image.height,
    ),
    Math.hypot(
      (approxQuad[2].x - approxQuad[3].x) * image.width,
      (approxQuad[2].y - approxQuad[3].y) * image.height,
    ),
  );
  const spanY = Math.min(
    Math.hypot(
      (approxQuad[3].x - approxQuad[0].x) * image.width,
      (approxQuad[3].y - approxQuad[0].y) * image.height,
    ),
    Math.hypot(
      (approxQuad[2].x - approxQuad[1].x) * image.width,
      (approxQuad[2].y - approxQuad[1].y) * image.height,
    ),
  );
  const winX = Math.max(12, Math.round(image.width * 0.035));
  const winY = Math.max(12, Math.round(image.height * 0.035));
  const safeX = Math.max(6, Math.floor(spanX * 0.018));
  const safeY = Math.max(6, Math.floor(spanY * 0.016));
  const innerX = Math.max(6, Math.min(Math.round(winX * 0.55), safeX));
  const innerY = Math.max(6, Math.min(Math.round(winY * 0.55), safeY));
  const grayAt = (px: number, py: number) => {
    const i = (py * image.width + px) * 4;
    return (
      image.data[i] * 0.2126 +
      image.data[i + 1] * 0.7152 +
      image.data[i + 2] * 0.0722
    );
  };
  for (const pt of approxQuad) {
    const cx0 = Math.round(pt.x * image.width),
      cy0 = Math.round(pt.y * image.height);
    const x0 = Math.max(0, cx0 - winX),
      x1 = Math.min(image.width - 1, cx0 + winX);
    const y0 = Math.max(0, cy0 - winY),
      y1 = Math.min(image.height - 1, cy0 + winY);
    const samples: number[] = [];
    for (let y = y0; y <= y1; y += 2)
      for (let x = x0; x <= x1; x += 2) samples.push(grayAt(x, y));
    samples.sort((a, b) => a - b);
    const dark = samples[Math.floor(samples.length * 0.05)] ?? 0;
    const light = samples[Math.floor(samples.length * 0.75)] ?? 255;
    if (light - dark < 45) return null;
    const mid = dark + (light - dark) * 0.42;
    let sumW = 0,
      sumX = 0,
      sumY = 0;
    for (
      let y = Math.max(0, cy0 - innerY);
      y <= Math.min(image.height - 1, cy0 + innerY);
      y++
    ) {
      for (
        let x = Math.max(0, cx0 - innerX);
        x <= Math.min(image.width - 1, cx0 + innerX);
        x++
      ) {
        const w = Math.max(0, mid - grayAt(x, y));
        if (w > 0) {
          sumW += w;
          sumX += x * w;
          sumY += y * w;
        }
      }
    }
    if (sumW <= 0) return null;
    refined.push({
      x: sumX / sumW / image.width,
      y: sumY / sumW / image.height,
    });
  }
  const quad = refined as Quad;
  return validQuad(quad) ? quad : approxQuad;
}

/** Direct single-pass projective warp from 4 fiducial centers [TL, TR, BR, BL]
 * into standardized 900×1273 (single) or 1800×1273 (a4) template space. */
export function warpRasterFromFiducials(
  source: Raster,
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
  single: boolean,
): Raster {
  const outW = single ? 900 : 1800;
  const outH = Math.round(outW * (single ? 210 / 148.5 : 210 / 297));
  const sx = outW / sheetWidth,
    sy = outH / sheetHeight;
  const x0 = fiducialInsetMm * sx,
    x1 = (sheetWidth - fiducialInsetMm) * sx;
  const y0 = fiducialInsetMm * sy,
    y1 = (sheetHeight - fiducialInsetMm) * sy;
  const spanX = x1 - x0,
    spanY = y1 - y0;

  const [p0, p1, p2, p3] = markerQuad.map((p) => ({
    x: p.x * source.width,
    y: p.y * source.height,
  }));
  const dx1 = p1.x - p2.x,
    dx2 = p3.x - p2.x,
    dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y,
    dy2 = p3.y - p2.y,
    dy3 = p0.y - p1.y + p2.y - p3.y;
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-8) throw new Error("มุมจุดดำไม่ถูกต้อง");
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    h = (dx1 * dy3 - dx3 * dy1) / det;
  const a = p1.x - p0.x + g * p1.x,
    b = p3.x - p0.x + h * p3.x,
    c = p0.x;
  const d = p1.y - p0.y + g * p1.y,
    e = p3.y - p0.y + h * p3.y,
    f = p0.y;

  const out = new Uint8ClampedArray(outW * outH * 4);
  const wMax = source.width - 1,
    hMax = source.height - 1;

  for (let y = 0; y < outH; y++) {
    const v = (y - y0) / spanY;
    for (let x = 0; x < outW; x++) {
      const u = (x - x0) / spanX;
      const denom = g * u + h * v + 1;
      const idx = (y * outW + x) * 4;
      if (denom <= 1e-6) {
        out[idx] = out[idx + 1] = out[idx + 2] = out[idx + 3] = 255;
        continue;
      }
      const srcX = (a * u + b * v + c) / denom;
      const srcY = (d * u + e * v + f) / denom;
      if (srcX < 0 || srcY < 0 || srcX > wMax || srcY > hMax) {
        out[idx] = out[idx + 1] = out[idx + 2] = out[idx + 3] = 255;
        continue;
      }
      const ix = Math.floor(srcX),
        iy = Math.floor(srcY);
      const ix1 = Math.min(ix + 1, wMax),
        iy1 = Math.min(iy + 1, hMax);
      const fx = srcX - ix,
        fy = srcY - iy;
      const w00 = (1 - fx) * (1 - fy),
        w10 = fx * (1 - fy),
        w01 = (1 - fx) * fy,
        w11 = fx * fy;
      const p00 = (iy * source.width + ix) * 4,
        p10 = (iy * source.width + ix1) * 4,
        p01 = (iy1 * source.width + ix) * 4,
        p11 = (iy1 * source.width + ix1) * 4;
      out[idx] =
        source.data[p00] * w00 +
        source.data[p10] * w10 +
        source.data[p01] * w01 +
        source.data[p11] * w11;
      out[idx + 1] =
        source.data[p00 + 1] * w00 +
        source.data[p10 + 1] * w10 +
        source.data[p01 + 1] * w01 +
        source.data[p11 + 1] * w11;
      out[idx + 2] =
        source.data[p00 + 2] * w00 +
        source.data[p10 + 2] * w10 +
        source.data[p01 + 2] * w01 +
        source.data[p11 + 2] * w11;
      out[idx + 3] = 255;
    }
  }
  return { width: outW, height: outH, data: out };
}

export function warpCanvasFromFiducials(
  source: HTMLCanvasElement,
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
  single: boolean,
): HTMLCanvasElement {
  const sctx = source.getContext("2d", { willReadFrequently: true });
  if (!sctx || !source.width || !source.height)
    throw new Error("อ่านภาพจากกล้องไม่ได้");
  const raw = sctx.getImageData(0, 0, source.width, source.height);
  const sourceRaster: Raster = {
    width: source.width,
    height: source.height,
    data: raw.data,
  };
  const refined =
    refineFiducialsOnRaster(sourceRaster, markerQuad) ?? markerQuad;
  const warped = warpRasterFromFiducials(
    sourceRaster,
    refined,
    sheetWidth,
    sheetHeight,
    single,
  );
  const canvas = document.createElement("canvas");
  canvas.width = warped.width;
  canvas.height = warped.height;
  const octx = canvas.getContext("2d");
  if (!octx) throw new Error("สร้างภาพหลังปรับมุมไม่ได้");
  const outData = octx.createImageData(warped.width, warped.height);
  outData.data.set(warped.data);
  octx.putImageData(outData, 0, 0);
  return canvas;
}
