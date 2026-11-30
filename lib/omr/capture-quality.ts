import { polygonArea, validQuad, type Quad } from "./camera-geometry";
import { fillPercentage } from "./detect-bubbles";
import {
  rasterRegion,
  readLockedQr,
  qrAlignmentError,
  type Raster,
} from "./scan-qr";
import type { LockedScanTemplate } from "@/types/scan";
import { resolveGeometry } from "./generate-template";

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
  const sides = quad.map((p, i) =>
    Math.hypot(
      (p.x - quad[(i + 1) % 4].x) * width,
      (p.y - quad[(i + 1) % 4].y) * height,
    ),
  );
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
    Math.min(sides[0], sides[2]) / paperWidth < 3.2 ||
    Math.min(sides[1], sides[3]) / paperHeight < 3.2
  )
    return "ขยับใกล้ขึ้น ภาพยังละเอียดไม่พอ";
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
  }
  return printed ? null : "ยังไม่พบกระดาษคำตอบ";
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
  const minX = Math.max(2, Math.floor((isRight ? sheetWidth - 13.5 : 2) * sx));
  const maxX = Math.min(
    leaf.width - 3,
    Math.ceil((isRight ? sheetWidth - 2 : 13.5) * sx),
  );
  const minY = Math.max(
    2,
    Math.floor((isBottom ? sheetHeight - 13.5 : 2) * sy),
  );
  const maxY = Math.min(
    leaf.height - 3,
    Math.ceil((isBottom ? sheetHeight - 2 : 13.5) * sy),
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
