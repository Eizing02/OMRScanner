export type Point = { x: number; y: number };
export type Quad = [Point, Point, Point, Point];
/** Display smoothing only. Capture/stability always use the unsmoothed corners. */
export function smoothQuad(previous: Quad, current: Quad, weight = 0.55): Quad {
  return current.map((p, i) => ({
    x: previous[i].x + (p.x - previous[i].x) * weight,
    y: previous[i].y + (p.y - previous[i].y) * weight,
  })) as Quad;
}
export function polygonArea(quad: Quad) {
  return (
    Math.abs(
      quad.reduce(
        (sum, p, i) =>
          sum + p.x * quad[(i + 1) % 4].y - p.y * quad[(i + 1) % 4].x,
        0,
      ),
    ) / 2
  );
}
export function validQuad(quad: Quad) {
  if (
    quad.some(
      (p) =>
        !Number.isFinite(p.x) ||
        !Number.isFinite(p.y) ||
        p.x < 0 ||
        p.x > 1 ||
        p.y < 0 ||
        p.y > 1,
    )
  )
    return false;
  const cross = quad.map((p, i) => {
    const a = quad[(i + 1) % 4],
      b = quad[(i + 2) % 4];
    return (a.x - p.x) * (b.y - a.y) - (a.y - p.y) * (b.x - a.x);
  });
  return polygonArea(quad) > 0.04 && cross.every((c) => c > 0);
}
export function motionDistance(a: Quad, b: Quad) {
  return Math.max(
    ...a.map((point, i) => Math.hypot(point.x - b[i].x, point.y - b[i].y)),
  );
}
export const defaultQuad: Quad = [
  { x: 0.12, y: 0.14 },
  { x: 0.88, y: 0.14 },
  { x: 0.88, y: 0.86 },
  { x: 0.12, y: 0.86 },
];
export function candidatePaperQuad(quad: Quad | null): quad is Quad {
  if (!quad || !validQuad(quad) || polygonArea(quad) < 0.16) return false;
  const sides = quad.map((p, i) =>
    Math.hypot(p.x - quad[(i + 1) % 4].x, p.y - quad[(i + 1) % 4].y),
  );
  return (
    Math.max(
      sides[0] / sides[2],
      sides[2] / sides[0],
      sides[1] / sides[3],
      sides[3] / sides[1],
    ) <= 1.85
  );
}
export function inferQuadSinglePaper(
  quad: Quad,
  width: number,
  height: number,
): boolean | null {
  if (!candidatePaperQuad(quad) || width <= 0 || height <= 0) return null;
  const sides = quad.map((p, i) =>
    Math.hypot(
      (p.x - quad[(i + 1) % 4].x) * width,
      (p.y - quad[(i + 1) % 4].y) * height,
    ),
  );
  const ratio = (sides[0] + sides[2]) / (sides[1] + sides[3]);
  if (ratio >= 1.15 && ratio <= 1.75) return false;
  if (ratio >= 0.52 && ratio <= 0.88) return true;
  return null;
}
/** Filters inner-table false contours, single-frame jumps and 1-frame dropouts. */
export class QuadTracker {
  private active: Quad | null = null;
  private display: Quad = defaultQuad;
  private candidate: { quad: Quad; count: number } | null = null;
  private misses = 0;

  reset() {
    this.active = null;
    this.display = defaultQuad;
    this.candidate = null;
    this.misses = 0;
  }

  observe(
    raw: Quad | null,
    preferCurrent = false,
  ): { quad: Quad | null; display: Quad; movement: number; held: boolean } {
    if (!candidatePaperQuad(raw)) {
      this.candidate = null;
      if (this.active && this.misses < 1) {
        this.misses++;
        return {
          quad: this.active,
          display: this.display,
          movement: 0.02,
          held: true,
        };
      }
      this.active = null;
      this.misses = 0;
      return { quad: null, display: this.display, movement: 1, held: false };
    }
    this.misses = 0;
    if (!this.active) {
      this.active = raw;
      this.display = raw;
      this.candidate = null;
      return { quad: raw, display: raw, movement: 0, held: false };
    }
    const jump = motionDistance(this.active, raw);
    const areaRatio =
      Math.max(polygonArea(this.active), polygonArea(raw)) /
      Math.max(0.01, Math.min(polygonArea(this.active), polygonArea(raw)));
    if (jump > 0.065 || areaRatio > 1.28) {
      const required = preferCurrent ? 3 : 2;
      if (this.candidate && motionDistance(this.candidate.quad, raw) < 0.045) {
        this.candidate = { quad: raw, count: this.candidate.count + 1 };
      } else {
        this.candidate = { quad: raw, count: 1 };
      }
      if (this.candidate.count < required) {
        return {
          quad: this.active,
          display: this.display,
          movement: 0.02,
          held: true,
        };
      }
      this.active = raw;
      this.candidate = null;
      this.display = smoothQuad(this.display, raw, 0.45);
      return { quad: raw, display: this.display, movement: jump, held: false };
    }
    this.candidate = null;
    const prev = this.active;
    this.active = raw;
    const weight = jump < 0.022 ? 0.24 : 0.42;
    this.display = smoothQuad(this.display, raw, weight);
    return {
      quad: raw,
      display: this.display,
      movement: motionDistance(prev, raw),
      held: false,
    };
  }
}
/** Forward homography from rectified paper (0..1) into the displayed camera quad. */
export function paperPoint(quad: Quad, u: number, v: number): Point {
  const [a, b, c, d] = quad;
  const dx1 = b.x - c.x,
    dx2 = d.x - c.x,
    dx3 = a.x - b.x + c.x - d.x;
  const dy1 = b.y - c.y,
    dy2 = d.y - c.y,
    dy3 = a.y - b.y + c.y - d.y;
  const determinant = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(determinant) < 1e-8) throw new Error("INVALID_QUAD");
  const g = (dx3 * dy2 - dx2 * dy3) / determinant,
    h = (dx1 * dy3 - dx3 * dy1) / determinant;
  const w = g * u + h * v + 1;
  return {
    x: ((b.x - a.x + g * b.x) * u + (d.x - a.x + h * d.x) * v + a.x) / w,
    y: ((b.y - a.y + g * b.y) * u + (d.y - a.y + h * d.y) * v + a.y) / w,
  };
}
