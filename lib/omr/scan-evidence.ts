import { alignOpticalSheet } from "./detect-bubbles";
import type { answerBubbles, SheetGeometry } from "./generate-template";
import type { Raster } from "./scan-qr";

export function evidenceLeaf(width: number, slot: number, split: boolean) {
  if (!split) return { left: 0, width };
  const half = Math.floor(width / 2);
  return slot === 1
    ? { left: half, width: width - half }
    : { left: 0, width: half };
}

// Convert the saved leaf's reading coordinates to its position in the same JPEG.
export function evidenceAlignment(
  raster: Raster,
  geometry: SheetGeometry,
  left: number,
) {
  try {
    const { mapPoint, reliable } = alignOpticalSheet(raster, geometry);
    if (!reliable) return;
    return (x: number, y: number) => {
      const point = mapPoint(x, y);
      return { x: left + point.x, y: point.y };
    };
  } catch {
    return;
  }
}

type Bubble = ReturnType<typeof answerBubbles>[number];
type Ring = { x: number; y: number; rx: number; ry: number };
const directions = Array.from({ length: 16 }, (_, index) => {
  const angle = (index * Math.PI) / 8;
  return { x: Math.cos(angle), y: Math.sin(angle) };
});

/** Match the visible printed outline near each registered answer. Paper can
 * bow inside otherwise well-aligned corners. This only moves review rings. */
export function alignEvidenceBubbles(
  raster: Raster,
  geometry: SheetGeometry,
  bubbles: Bubble[],
  left: number,
) {
  const pointAt = evidenceAlignment(raster, geometry, left);
  if (!pointAt) return;
  const { width, height, data } = raster;
  const luminance = new Uint8Array(width * height);
  for (let index = 0; index < luminance.length; index++) {
    const pixel = 4 * index;
    luminance[index] =
      (54 * data[pixel] + 183 * data[pixel + 1] + 19 * data[pixel + 2]) >> 8;
  }
  const matches = new Map<Bubble, { ring: Ring; dx: number; dy: number }>();
  for (const bubble of bubbles) {
    const center = pointAt(bubble.x, bubble.y);
    const radius = geometry.bubbleRadius;
    const across = pointAt(bubble.x + radius, bubble.y);
    const down = pointAt(bubble.x, bubble.y + radius);
    const rx = Math.hypot(across.x - center.x, across.y - center.y);
    const ry = Math.hypot(down.x - center.x, down.y - center.y);
    const search = Math.max(2, Math.floor(Math.min(rx, ry) * 0.68));
    const x = Math.round(center.x - left);
    const y = Math.round(center.y);
    const margin = Math.ceil(Math.max(rx, ry) * 1.27) + search + 1;
    if (x < margin || y < margin || x + margin >= width || y + margin >= height)
      continue;
    const probes = directions.map((direction) => {
      const dx = direction.x * rx,
        dy = direction.y * ry;
      const offset = (factor: number) =>
        Math.round(dy * factor) * width + Math.round(dx * factor);
      return { rim: offset(1), innerRim: offset(0.89), outside: offset(1.24) };
    });
    function score(dx: number, dy: number) {
      const index = (y + dy) * width + x + dx;
      let support = 0;
      // Opposite arcs must both be darker than the paper just outside the rim.
      // A Thai letter, grid rule or single streak of pencil cannot match alone.
      for (let angle = 0; angle < 8; angle++) {
        const a = probes[angle],
          b = probes[angle + 8];
        const contrastA =
          luminance[index + a.outside] -
          Math.min(luminance[index + a.rim], luminance[index + a.innerRim]);
        const contrastB =
          luminance[index + b.outside] -
          Math.min(luminance[index + b.rim], luminance[index + b.innerRim]);
        support += Math.max(0, Math.min(90, contrastA, contrastB));
      }
      return support / 8 - 0.6 * Math.hypot(dx, dy);
    }
    let best = { dx: 0, dy: 0, score: score(0, 0) };
    for (let dy = -search; dy <= search; dy += 2) {
      for (let dx = -search; dx <= search; dx += 2) {
        const strength = score(dx, dy);
        if (strength > best.score) best = { dx, dy, score: strength };
      }
    }
    const coarse = best;
    for (let dy = coarse.dy - 1; dy <= coarse.dy + 1; dy++) {
      for (let dx = coarse.dx - 1; dx <= coarse.dx + 1; dx++) {
        const strength = score(dx, dy);
        if (strength > best.score) best = { dx, dy, score: strength };
      }
    }
    if (best.score < 8) continue;
    const ring = {
      x: x + left + best.dx,
      y: y + best.dy,
      rx: rx * 1.13,
      ry: ry * 1.13,
    };
    matches.set(bubble, { ring, dx: ring.x - center.x, dy: ring.y - center.y });
  }
  const rings = new Map<Bubble, Ring>();
  if (matches.size < bubbles.length * 0.6) return { pointAt, rings };
  // Nearby printed circles move together. Leave a ring off when its best hit
  // disagrees with that neighborhood (for example an eraser mark or a ruling).
  const neighborhood =
    (2.2 * Math.max(geometry.answerStepX, geometry.answerStepY)) ** 2;
  for (const [bubble, match] of matches) {
    const xs = [],
      ys = [];
    for (const [near, value] of matches) {
      if (
        near === bubble ||
        (near.x - bubble.x) ** 2 + (near.y - bubble.y) ** 2 > neighborhood
      )
        continue;
      xs.push(value.dx);
      ys.push(value.dy);
    }
    if (xs.length >= 4) {
      xs.sort((a, b) => a - b);
      ys.sort((a, b) => a - b);
      const median = Math.floor(xs.length / 2);
      if (
        Math.hypot(match.dx - xs[median], match.dy - ys[median]) >
        Math.min(match.ring.rx, match.ring.ry) * 0.25
      )
        continue;
    }
    rings.set(bubble, match.ring);
  }
  return { pointAt, rings };
}
