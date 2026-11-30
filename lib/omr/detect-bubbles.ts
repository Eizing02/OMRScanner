import type { LockedScanTemplate, OpticalRead } from "@/types/scan";
import type { Raster } from "./scan-qr";
import { choices } from "@/types/exam";
import { resolveGeometry, type SheetGeometry } from "./generate-template";

// Sample only the inner disk: exclude outlines. Ink printed in a blank bubble
// is deliberately not treated as a mark until the marked-area threshold is met.
export function fillPercentage(
  image: Raster,
  x: number,
  y: number,
  radius: number,
  threshold = 155,
) {
  let ink = 0,
    total = 0;
  for (let py = Math.floor(y - radius); py <= Math.ceil(y + radius); py++) {
    for (let px = Math.floor(x - radius); px <= Math.ceil(x + radius); px++) {
      if (
        px < 0 ||
        py < 0 ||
        px >= image.width ||
        py >= image.height ||
        (px - x) ** 2 + (py - y) ** 2 > radius ** 2
      )
        continue;
      const i = (py * image.width + px) * 4;
      const luminance =
        image.data[i] * 0.2126 +
        image.data[i + 1] * 0.7152 +
        image.data[i + 2] * 0.0722;
      if (luminance < threshold) ink++;
      total++;
    }
  }
  return total ? Math.round((ink / total) * 10000) / 100 : 0;
}
export function classifyFills(fills: number[]) {
  const marked = fills
    .map((fill, i) => ({ fill, i }))
    .filter((x) => x.fill >= 55);
  const sorted = [...fills].sort((a, b) => b - a);
  if (marked.length > 1)
    return { index: null, state: "multiple" as const, confidence: 1 };
  if (marked.length === 1) {
    const close = sorted[0] - (sorted[1] ?? 0) < 18;
    return {
      index: marked[0].i,
      state: close ? ("ambiguous" as const) : ("valid" as const),
      confidence: Math.min(1, (sorted[0] - (sorted[1] ?? 0)) / 65),
    };
  }
  if (sorted[0] < 20)
    return { index: null, state: "blank" as const, confidence: 1 };
  return {
    index: fills.indexOf(sorted[0]),
    state: "ambiguous" as const,
    confidence: 0,
  };
}
function pixelLuminance(image: Raster, px: number, py: number) {
  const i = (py * image.width + px) * 4;
  return (
    image.data[i] * 0.2126 +
    image.data[i + 1] * 0.7152 +
    image.data[i + 2] * 0.0722
  );
}

/** Estimate local paper-white luminance around a bubble or marker using the
 * 80th percentile of a surrounding ring so grid lines or adjacent filled
 * bubbles do not drag down the paper background reference. */
function localPaperThreshold(
  image: Raster,
  x: number,
  y: number,
  innerRadius: number,
) {
  const rMin = innerRadius * 1.55;
  const rMax = innerRadius * 2.55;
  const rMin2 = rMin * rMin;
  const rMax2 = rMax * rMax;
  const x0 = Math.max(0, Math.floor(x - rMax));
  const x1 = Math.min(image.width - 1, Math.ceil(x + rMax));
  const y0 = Math.max(0, Math.floor(y - rMax));
  const y1 = Math.min(image.height - 1, Math.ceil(y + rMax));
  const step = rMax > 14 ? 2 : 1;
  const samples: number[] = [];
  for (let py = y0; py <= y1; py += step) {
    const dy2 = (py - y) ** 2;
    for (let px = x0; px <= x1; px += step) {
      const d2 = (px - x) ** 2 + dy2;
      if (d2 < rMin2 || d2 > rMax2) continue;
      samples.push(pixelLuminance(image, px, py));
    }
  }
  if (!samples.length) return 155;
  samples.sort((a, b) => a - b);
  const paperWhite = samples[Math.floor(samples.length * 0.8)] ?? 255;
  return Math.max(40, Math.min(162, Math.round(paperWhite * 0.635)));
}

/** Refine a verified 3×3 mm corner marker's dark centroid within a bounded
 * window so minor residual shift, scale, or keystone error does not offset
 * the 5-digit student ID or answer bubbles. */
function refineMarkerCenter(
  image: Raster,
  expectedX: number,
  expectedY: number,
  scale: number,
  threshold: number,
) {
  const searchRadius = Math.max(3, Math.round(scale * 2.1));
  const maxShift = scale * 1.5;
  const x0 = Math.max(0, Math.floor(expectedX - searchRadius));
  const x1 = Math.min(image.width - 1, Math.ceil(expectedX + searchRadius));
  const y0 = Math.max(0, Math.floor(expectedY - searchRadius));
  const y1 = Math.min(image.height - 1, Math.ceil(expectedY + searchRadius));
  let sumW = 0,
    sumX = 0,
    sumY = 0;
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const w = threshold - pixelLuminance(image, px, py);
      if (w > 0) {
        sumW += w;
        sumX += px * w;
        sumY += py * w;
      }
    }
  }
  if (sumW <= 0) return { x: expectedX, y: expectedY, verified: false };
  const cx = sumX / sumW;
  const cy = sumY / sumW;
  if (Math.hypot(cx - expectedX, cy - expectedY) > maxShift) {
    return { x: expectedX, y: expectedY, verified: false };
  }
  return { x: cx, y: cy, verified: true };
}

export function alignOpticalSheet(image: Raster, g: SheetGeometry) {
  const sx = image.width / g.sheetWidth,
    sy = image.height / g.sheetHeight;
  if (Math.abs(sx / sy - 1) > 0.035)
    throw new Error(
      "สัดส่วนภาพไม่ตรงกับกระดาษ เลือก A4 ทั้งแผ่นหรือครึ่งแผ่นให้ถูกต้อง",
    );
  const scale = Math.min(sx, sy);
  if (scale < 3.2)
    throw new Error("ภาพละเอียดไม่พอ กรุณาถ่ายกระดาษให้ใกล้ขึ้น");
  // Registration markers are required evidence that this is the entire sheet,
  // not a QR crop or a page stretched to an arbitrary bounding rectangle.
  const markerRadius = 0.65 * scale;
  const refinedMarkers: ReturnType<typeof refineMarkerCenter>[] = [];
  for (const { x, y } of g.markers) {
    const mx = (x + 1.5) * sx;
    const my = (y + 1.5) * sy;
    const markerThreshold = localPaperThreshold(image, mx, my, 1.5 * scale);
    if (fillPercentage(image, mx, my, markerRadius, markerThreshold) < 55)
      throw new Error(
        "จุดจัดแนวไม่ครบ กรุณาปรับมุมให้รวมทั้งกระดาษและจุดดำทั้ง 4 มุม",
      );
    refinedMarkers.push(
      refineMarkerCenter(image, mx, my, scale, markerThreshold),
    );
  }
  const [mTL, mTR, mBL, mBR] = refinedMarkers;
  const markerSpanX = g.markers[1].x - g.markers[0].x;
  const markerSpanY = g.markers[2].y - g.markers[0].y;
  const mapPoint = (xMm: number, yMm: number) => {
    const u = (xMm - (g.markers[0].x + 1.5)) / markerSpanX;
    const v = (yMm - (g.markers[0].y + 1.5)) / markerSpanY;
    const w00 = (1 - u) * (1 - v);
    const w10 = u * (1 - v);
    const w01 = (1 - u) * v;
    const w11 = u * v;
    return {
      x: w00 * mTL.x + w10 * mTR.x + w01 * mBL.x + w11 * mBR.x,
      y: w00 * mTL.y + w10 * mTR.y + w01 * mBL.y + w11 * mBR.y,
    };
  };
  return {
    scale,
    mapPoint,
    reliable: refinedMarkers.every((marker) => marker.verified),
  };
}

export function readOpticalMarks(
  image: Raster,
  template: LockedScanTemplate,
): OpticalRead {
  const omr = template.omr_json;
  const layout = template.layout_json;
  const { scale, mapPoint } = alignOpticalSheet(image, resolveGeometry(layout));
  const bubbleRadius = 1.8 * scale * 0.76;
  const sample = (xMm: number, yMm: number) => {
    const pt = mapPoint(xMm, yMm);
    const threshold = localPaperThreshold(image, pt.x, pt.y, bubbleRadius);
    return fillPercentage(image, pt.x, pt.y, bubbleRadius, threshold);
  };
  const digits = Array.from({ length: 5 }, (_, digit) => {
    const fills = omr.centersMm.id
      .filter((b) => b.digit === digit)
      .map((b) => sample(b.x, b.y));
    const read = classifyFills(fills);
    return {
      digit,
      value: read.state === "valid" ? read.index : null,
      state: read.state,
      fills,
    };
  });
  const answers = Array.from({ length: layout.questionCount }, (_, i) => {
    const fills = omr.centersMm.answers
      .filter((b) => b.question === i + 1)
      .map((b) => sample(b.x, b.y));
    const read = classifyFills(fills);
    return {
      question: i + 1,
      choice: read.index === null ? null : choices[read.index],
      state: read.state,
      fills,
      confidence: read.confidence,
    };
  });
  return {
    studentCode: digits.every((d) => d.value !== null)
      ? digits.map((d) => String(d.value)).join("")
      : null,
    digits,
    answers,
  };
}
