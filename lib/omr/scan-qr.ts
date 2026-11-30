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

function readCanvasPageQrs(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height)
    return { token: null, twoUp: false };
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const qrs = readPageQrs({
    width: canvas.width,
    height: canvas.height,
    data: image.data,
  });
  if (qrs.left && qrs.right) return { token: qrs.left, twoUp: true };
  return { token: qrs.whole ?? qrs.left ?? qrs.right ?? null, twoUp: false };
}

/** Browser live/photo QR lock: native BarcodeDetector -> full/split jsQR -> warped quad jsQR. */
export async function detectBrowserSetQr(
  source: HTMLCanvasElement,
  candidateQuad?: Quad | null,
  singleHint = true,
  scratch?: HTMLCanvasElement,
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
      /* Fall through to deterministic jsQR passes. */
    }
  }
  const frame = scratch ?? document.createElement("canvas");
  try {
    const scale = Math.min(1, 1500 / Math.max(source.width, source.height));
    frame.width = Math.max(1, Math.round(source.width * scale));
    frame.height = Math.max(1, Math.round(source.height * scale));
    frame.getContext("2d")?.drawImage(source, 0, 0, frame.width, frame.height);
    const direct = readCanvasPageQrs(frame);
    if (direct.token) return direct;
    if (candidateQuad && validQuad(candidateQuad)) {
      for (const single of [singleHint, !singleHint]) {
        let rectified: HTMLCanvasElement | null = null;
        try {
          rectified = warpCanvas(frame, candidateQuad, single, 540);
          const warped = readCanvasPageQrs(rectified);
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
