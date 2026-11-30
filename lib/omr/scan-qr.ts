import jsQR from "jsqr";
import { setTokenSchema } from "@/types/scan";
import type { LockedScanTemplate } from "@/types/scan";
import { resolveGeometry } from "./generate-template";
import { validQuad, type Quad } from "./camera-geometry";
import { warpCanvas } from "./perspective-canvas";

export type Raster = { width: number; height: number; data: Uint8ClampedArray };
export function rasterRegion(
  image: Raster,
  left: number,
  width: number,
): Raster {
  const x = Math.max(0, Math.floor(left)),
    w = Math.min(Math.floor(width), image.width - x);
  const data = new Uint8ClampedArray(w * image.height * 4);
  for (let y = 0; y < image.height; y++)
    data.set(
      image.data.subarray(
        (y * image.width + x) * 4,
        (y * image.width + x + w) * 4,
      ),
      y * w * 4,
    );
  return { width: w, height: image.height, data };
}
export function readSetQr(image: Raster): string | null {
  return readSetQrDetails(image)?.token ?? null;
}
export function readSetQrDetails(image: Raster) {
  const result = jsQR(image.data, image.width, image.height, {
    inversionAttempts: "attemptBoth",
  });
  const parsed = setTokenSchema.safeParse(result?.data);
  return parsed.success && result
    ? { token: parsed.data, location: result.location }
    : null;
}
export type SetQrRead = NonNullable<ReturnType<typeof readSetQrDetails>>;

/** Rectified orientation is part of optical safety: symmetric corner marks cannot prove it. */
export function qrAlignmentError(
  image: Raster,
  template: LockedScanTemplate,
  qr: SetQrRead,
) {
  const {
    topLeftCorner: a,
    topRightCorner: b,
    bottomRightCorner: c,
    bottomLeftCorner: d,
  } = qr.location;
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  if (Math.abs(angle) > 0.25)
    return "หมุนกระดาษให้หัวอยู่ด้านบน แล้วปรับมุมใหม่";
  const geometry = resolveGeometry(template.layout_json);
  const expected = geometry.qr;
  const scale = image.width / geometry.sheetWidth;
  const cx = (a.x + b.x + c.x + d.x) / 4 / scale;
  const cy =
    (a.y + b.y + c.y + d.y) / 4 / (image.height / geometry.sheetHeight);
  if (
    Math.abs(cx - (expected.x + expected.width / 2)) > 4 ||
    Math.abs(cy - (expected.y + expected.width / 2)) > 4
  )
    return "ตำแหน่ง QR ไม่ตรงแม่แบบ เลือกขนาดกระดาษและปรับมุมใหม่";
  return null;
}
/** Decode the locked QR ROI first, with full-leaf fallback. Never accept the cached live QR as evidence. */
export function readLockedQr(
  image: Raster,
  template: LockedScanTemplate,
): SetQrRead | null {
  const geometry = resolveGeometry(template.layout_json),
    qr = geometry.qr;
  const sx = image.width / geometry.sheetWidth,
    sy = image.height / geometry.sheetHeight;
  const x = Math.max(0, Math.floor((qr.x - 4) * sx)),
    y = Math.max(0, Math.floor((qr.y - 4) * sy));
  const w = Math.min(image.width - x, Math.ceil((qr.width + 8) * sx)),
    h = Math.min(image.height - y, Math.ceil((qr.width + 8) * sy));
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++)
    pixels.set(
      image.data.subarray(
        ((row + y) * image.width + x) * 4,
        ((row + y) * image.width + x + w) * 4,
      ),
      row * w * 4,
    );
  const found = readSetQrDetails({ width: w, height: h, data: pixels });
  if (!found) return readSetQrDetails(image);
  const location = Object.fromEntries(
    Object.entries(found.location).map(([name, p]) => [
      name,
      { x: p.x + x, y: p.y + y },
    ]),
  ) as SetQrRead["location"];
  return { token: found.token, location };
}
export function readPageQrs(image: Raster) {
  const whole = readSetQr(image);
  const half = Math.floor(image.width / 2);
  const left = readSetQr(rasterRegion(image, 0, half));
  const right = readSetQr(rasterRegion(image, half, image.width - half));
  return { whole, left, right };
}

type NativeQrDetector = {
  detect: (
    source: HTMLCanvasElement,
  ) => Promise<{ rawValue?: string; boundingBox?: { x: number } }[]>;
};
type NativeQrConstructor = {
  new (options: { formats: string[] }): NativeQrDetector;
  getSupportedFormats?: () => Promise<string[]>;
};
let cachedNativeQr: Promise<NativeQrDetector | null> | null = null;
function getNativeQrDetector(): Promise<NativeQrDetector | null> {
  if (cachedNativeQr) return cachedNativeQr;
  cachedNativeQr = (async () => {
    const Ctor = (
      globalThis as unknown as { BarcodeDetector?: NativeQrConstructor }
    ).BarcodeDetector;
    if (!Ctor) return null;
    try {
      if (typeof Ctor.getSupportedFormats === "function") {
        const formats = await Ctor.getSupportedFormats();
        if (!formats.includes("qr_code")) return null;
      }
      return new Ctor({ formats: ["qr_code"] });
    } catch {
      return null;
    }
  })();
  return cachedNativeQr;
}

function readCanvasPageQrs(
  canvas: HTMLCanvasElement,
  pageReader: typeof readPageQrs = readPageQrs,
) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height)
    return { token: null, twoUp: false };
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const qrs = pageReader({
    width: canvas.width,
    height: canvas.height,
    data: image.data,
  });
  if (qrs.left && qrs.right) return { token: qrs.left, twoUp: true };
  return { token: qrs.whole ?? qrs.left ?? qrs.right ?? null, twoUp: false };
}

/** Browser live/photo QR lock: native BarcodeDetector -> full/split QR -> warped quad QR. */
export async function detectBrowserSetQr(
  source: HTMLCanvasElement,
  candidateQuad?: Quad | null,
  singleHint = true,
  scratch?: HTMLCanvasElement,
  pageReader: typeof readPageQrs = readPageQrs,
): Promise<{ token: string | null; twoUp: boolean }> {
  if (!source.width || !source.height) return { token: null, twoUp: false };
  const native = await getNativeQrDetector();
  if (native) {
    try {
      const codes = await native.detect(source);
      const valid = codes.flatMap((code) => {
        const parsed = setTokenSchema.safeParse(code.rawValue);
        return parsed.success
          ? [{ token: parsed.data, x: code.boundingBox?.x ?? 0 }]
          : [];
      });
      if (valid.length > 0) {
        const xs = valid.map((v) => v.x);
        const twoUp =
          valid.length >= 2 &&
          Math.max(...xs) - Math.min(...xs) > source.width * 0.22;
        return { token: valid[0].token, twoUp };
      }
    } catch {
      /* Fall through to deterministic QR passes. */
    }
  }
  const frame = scratch ?? document.createElement("canvas");
  try {
    const scale = Math.min(1, 1500 / Math.max(source.width, source.height));
    frame.width = Math.max(1, Math.round(source.width * scale));
    frame.height = Math.max(1, Math.round(source.height * scale));
    frame.getContext("2d")?.drawImage(source, 0, 0, frame.width, frame.height);
    const direct = readCanvasPageQrs(frame, pageReader);
    if (direct.token) return direct;
    if (candidateQuad && validQuad(candidateQuad)) {
      for (const single of [singleHint, !singleHint]) {
        let rectified: HTMLCanvasElement | null = null;
        try {
          rectified = warpCanvas(frame, candidateQuad, single, 540);
          const warped = readCanvasPageQrs(rectified, pageReader);
          if (warped.token) return warped;
        } catch {
          /* Ignore degenerate quad candidates during preview. */
        } finally {
          if (rectified) rectified.width = rectified.height = 0;
        }
      }
    }
    return { token: null, twoUp: false };
  } finally {
    if (!scratch) frame.width = frame.height = 0;
  }
}

export function rotateRaster180(image: Raster): Raster {
  const total = image.width * image.height;
  const out = new Uint8ClampedArray(total * 4);
  for (let i = 0; i < total; i++) {
    const src = (total - 1 - i) * 4;
    const dst = i * 4;
    out[dst] = image.data[src];
    out[dst + 1] = image.data[src + 1];
    out[dst + 2] = image.data[src + 2];
    out[dst + 3] = image.data[src + 3];
  }
  return { width: image.width, height: image.height, data: out };
}

function cropSubRaster(
  image: Raster,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Raster {
  const sx = Math.max(0, Math.floor(x0)),
    sy = Math.max(0, Math.floor(y0));
  const sw = Math.max(1, Math.min(image.width - sx, Math.ceil(w))),
    sh = Math.max(1, Math.min(image.height - sy, Math.ceil(h)));
  const data = new Uint8ClampedArray(sw * sh * 4);
  for (let row = 0; row < sh; row++) {
    const srcStart = ((sy + row) * image.width + sx) * 4;
    data.set(image.data.subarray(srcStart, srcStart + sw * 4), row * sw * 4);
  }
  return { width: sw, height: sh, data };
}

function qrAngle(qr: SetQrRead) {
  return Math.atan2(
    qr.location.topRightCorner.y - qr.location.topLeftCorner.y,
    qr.location.topRightCorner.x - qr.location.topLeftCorner.x,
  );
}

/** Reads QR from an already-flattened sheet, auto-correcting 180° upside-down sheets. */
export function orientAndReadFlattenedQr(
  image: Raster,
  single: boolean,
): {
  token: string | null;
  raster: Raster;
  rotated180: boolean;
  twoUp: boolean;
} {
  const inspectLeaf = (leaf: Raster) => {
    const topRight = cropSubRaster(
      leaf,
      leaf.width * 0.5,
      leaf.height * 0.05,
      leaf.width * 0.49,
      leaf.height * 0.36,
    );
    const upright = readSetQrDetails(topRight);
    if (upright && Math.abs(qrAngle(upright)) <= 0.35) {
      return { token: upright.token, upsideDown: false };
    }
    const bottomLeft = cropSubRaster(
      leaf,
      leaf.width * 0.01,
      leaf.height * 0.59,
      leaf.width * 0.49,
      leaf.height * 0.36,
    );
    const inverted = readSetQrDetails(bottomLeft);
    if (inverted && Math.abs(qrAngle(inverted)) >= Math.PI * 0.65) {
      return { token: inverted.token, upsideDown: true };
    }
    const full = readSetQrDetails(leaf);
    if (!full) return null;
    if (Math.abs(qrAngle(full)) >= Math.PI * 0.65)
      return { token: full.token, upsideDown: true };
    if (Math.abs(qrAngle(full)) <= 0.35)
      return { token: full.token, upsideDown: false };
    return null;
  };

  if (!single) {
    const half = Math.floor(image.width / 2);
    const left = inspectLeaf(rasterRegion(image, 0, half));
    const right = inspectLeaf(rasterRegion(image, half, image.width - half));
    const found = left ?? right ?? inspectLeaf(image);
    if (!found)
      return { token: null, raster: image, rotated180: false, twoUp: false };
    const raster = found.upsideDown ? rotateRaster180(image) : image;
    return {
      token: found.token,
      raster,
      rotated180: found.upsideDown,
      twoUp: Boolean(left && right),
    };
  }

  const singleRead = inspectLeaf(image);
  if (!singleRead)
    return { token: null, raster: image, rotated180: false, twoUp: false };
  const raster = singleRead.upsideDown ? rotateRaster180(image) : image;
  return {
    token: singleRead.token,
    raster,
    rotated180: singleRead.upsideDown,
    twoUp: false,
  };
}

export function orientAndReadCanvasQr(
  canvas: HTMLCanvasElement,
  single: boolean,
): { token: string | null; rotated180: boolean; twoUp: boolean } {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height)
    return { token: null, rotated180: false, twoUp: false };
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const result = orientAndReadFlattenedQr(
    { width: canvas.width, height: canvas.height, data: pixels.data },
    single,
  );
  if (result.rotated180) {
    const out = ctx.createImageData(canvas.width, canvas.height);
    out.data.set(result.raster.data);
    ctx.putImageData(out, 0, 0);
  }
  return {
    token: result.token,
    rotated180: result.rotated180,
    twoUp: result.twoUp,
  };
}
