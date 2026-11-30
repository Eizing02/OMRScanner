import {
  detectLiveFiducials,
  fiducialTargetZones,
  refineFiducialsOnRaster,
  warpCanvasFromFiducials,
  warpRasterFromFiducials,
} from "./capture-quality";
import type { Point, Quad } from "./camera-geometry";
import {
  orientAndReadCanvasQr,
  orientAndReadFlattenedQr,
  readPageQrs,
  type Raster,
} from "./scan-qr";

export type CvEngineMode = "auto" | "rust" | "ts";
export type ActiveCvEngine = "rust-wasm" | "ts";

interface OmrCvWasmExports {
  memory: WebAssembly.Memory;
  cv_input_ptr: (byteLen: number) => number;
  cv_output_ptr: () => number;
  cv_output_len: () => number;
  cv_result_f64_ptr: () => number;
  cv_token_ptr: () => number;
  cv_token_len: () => number;
  cv_reset_buffers: () => void;
  cv_detect_live_fiducials: (
    width: number,
    height: number,
    single: number,
  ) => number;
  cv_refine_and_warp_fiducials: (
    width: number,
    height: number,
    single: number,
    sheetW: number,
    sheetH: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
  ) => number;
  cv_orient_and_read_qr: (
    width: number,
    height: number,
    single: number,
    useOutputBuf: number,
  ) => number;
  cv_read_page_qrs: (width: number, height: number) => number;
}

const WASM_ASSET_URL = "/omr-assets/omr-cv.wasm";
const utf8Decoder = new TextDecoder();

let wasmExports: OmrCvWasmExports | null = null;
let wasmFailed = false;
let wasmLoading: Promise<ActiveCvEngine> | null = null;
let modeOverride: CvEngineMode | null = null;

export function configuredCvEngineMode(): CvEngineMode {
  if (modeOverride) return modeOverride;
  const raw = process.env.NEXT_PUBLIC_CV_ENGINE?.trim().toLowerCase();
  if (raw === "ts") return "ts";
  if (raw === "rust") return "rust";
  return "auto";
}

export function getActiveCvEngine(): ActiveCvEngine {
  return configuredCvEngineMode() !== "ts" && wasmExports && !wasmFailed
    ? "rust-wasm"
    : "ts";
}

/** Test/diagnostics hook to switch engine mode or simulate rollback cleanly. */
export function setCvEngineMode(mode: CvEngineMode | null) {
  modeOverride = mode;
}

function isOmrCvExports(value: unknown): value is OmrCvWasmExports {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return (
    e.memory instanceof WebAssembly.Memory &&
    typeof e.cv_input_ptr === "function" &&
    typeof e.cv_output_ptr === "function" &&
    typeof e.cv_output_len === "function" &&
    typeof e.cv_result_f64_ptr === "function" &&
    typeof e.cv_token_ptr === "function" &&
    typeof e.cv_token_len === "function" &&
    typeof e.cv_reset_buffers === "function" &&
    typeof e.cv_detect_live_fiducials === "function" &&
    typeof e.cv_refine_and_warp_fiducials === "function" &&
    typeof e.cv_orient_and_read_qr === "function" &&
    typeof e.cv_read_page_qrs === "function"
  );
}

/** Instantiates the Rust WASM CV module directly from raw bytes (Node/Vitest or custom loader). */
export async function initCvEngineFromBytes(
  bytes: ArrayBuffer | ArrayBufferView,
): Promise<ActiveCvEngine> {
  if (configuredCvEngineMode() === "ts") return "ts";
  try {
    const view =
      bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const buffer = new Uint8Array(view.byteLength);
    buffer.set(view);
    const instantiated = await WebAssembly.instantiate(buffer, {});
    const exports = instantiated.instance.exports;
    if (!isOmrCvExports(exports)) {
      wasmFailed = true;
      return "ts";
    }
    wasmExports = exports;
    wasmFailed = false;
    return "rust-wasm";
  } catch {
    wasmFailed = true;
    wasmExports = null;
    return "ts";
  }
}

/** Lazy, non-throwing browser initializer. Never blocks or breaks TS fallback. */
export async function initCvEngine(
  mode?: CvEngineMode,
): Promise<ActiveCvEngine> {
  const effective = mode ?? configuredCvEngineMode();
  if (effective === "ts") return "ts";
  if (wasmExports && !wasmFailed) return "rust-wasm";
  if (wasmFailed) return "ts";
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return "ts";
  }
  if (!wasmLoading) {
    wasmLoading = (async (): Promise<ActiveCvEngine> => {
      try {
        const response = await fetch(WASM_ASSET_URL, { cache: "force-cache" });
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        let instance: WebAssembly.Instance;
        if (
          typeof WebAssembly.instantiateStreaming === "function" &&
          response.headers.get("content-type")?.includes("application/wasm")
        ) {
          ({ instance } = await WebAssembly.instantiateStreaming(response, {}));
        } else {
          ({ instance } = await WebAssembly.instantiate(
            await response.arrayBuffer(),
            {},
          ));
        }
        if (!isOmrCvExports(instance.exports)) {
          throw new Error("INVALID_WASM_EXPORTS");
        }
        wasmExports = instance.exports;
        return "rust-wasm";
      } catch {
        wasmFailed = true;
        wasmExports = null;
        return "ts";
      } finally {
        wasmLoading = null;
      }
    })();
  }
  return wasmLoading;
}

/** Releases reusable scratch buffers when camera closes or unmounts. */
export function releaseCvBuffers() {
  try {
    wasmExports?.cv_reset_buffers();
  } catch {
    /* Ignore cleanup errors during teardown. */
  }
}

/** Resets module loader state (used by unit tests to verify fallback paths). */
export function resetCvEngineForTest() {
  releaseCvBuffers();
  wasmExports = null;
  wasmFailed = false;
  wasmLoading = null;
  modeOverride = null;
}

function activeWasm(): OmrCvWasmExports | null {
  if (configuredCvEngineMode() === "ts" || wasmFailed) return null;
  return wasmExports;
}

function writeInputRgba(
  wasm: OmrCvWasmExports,
  data: Uint8ClampedArray | Uint8Array,
) {
  const ptr = wasm.cv_input_ptr(data.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
}

function readTokenString(wasm: OmrCvWasmExports): string {
  const len = wasm.cv_token_len();
  if (!len) return "";
  const ptr = wasm.cv_token_ptr();
  return utf8Decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function copyOutputToCanvas(
  wasm: OmrCvWasmExports,
  outW: number,
  outH: number,
): HTMLCanvasElement {
  const byteLen = wasm.cv_output_len();
  const expected = outW * outH * 4;
  if (byteLen < expected) throw new Error("WASM_OUTPUT_SHORT");
  const ptr = wasm.cv_output_ptr();
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("สร้างภาพหลังปรับมุมไม่ได้");
  const outData = ctx.createImageData(outW, outH);
  outData.data.set(new Uint8Array(wasm.memory.buffer, ptr, expected));
  ctx.putImageData(outData, 0, 0);
  return canvas;
}

/** Drop-in accelerated 4-corner fiducial detection with automatic TS fallback. */
export function detectLiveFiducialsFast(
  image: Raster,
  single: boolean,
): ReturnType<typeof detectLiveFiducials> {
  const wasm = activeWasm();
  if (!wasm) return detectLiveFiducials(image, single);
  try {
    writeInputRgba(wasm, image.data);
    const count = wasm.cv_detect_live_fiducials(
      image.width,
      image.height,
      single ? 1 : 0,
    );
    if (count < 0) throw new Error("WASM_FIDUCIAL_ERROR");
    const resPtr = wasm.cv_result_f64_ptr();
    const out = new Float64Array(wasm.memory.buffer, resPtr, 22);
    const hasQuad = out[1] > 0.5;
    const locked: [boolean, boolean, boolean, boolean] = [
      out[2] > 0.5,
      out[3] > 0.5,
      out[4] > 0.5,
      out[5] > 0.5,
    ];
    const corners: [Point | null, Point | null, Point | null, Point | null] = [
      locked[0] ? { x: out[6], y: out[7] } : null,
      locked[1] ? { x: out[8], y: out[9] } : null,
      locked[2] ? { x: out[10], y: out[11] } : null,
      locked[3] ? { x: out[12], y: out[13] } : null,
    ];
    const quad: Quad | null = hasQuad
      ? [
          { x: out[14], y: out[15] },
          { x: out[16], y: out[17] },
          { x: out[18], y: out[19] },
          { x: out[20], y: out[21] },
        ]
      : null;
    const zones = fiducialTargetZones(image.width, image.height, single);
    return { corners, locked, count, quad, zones };
  } catch {
    wasmFailed = true;
    return detectLiveFiducials(image, single);
  }
}

/** Drop-in accelerated refine + projective warp on a raw Raster. */
export function refineAndWarpRasterFromFiducialsFast(
  source: Raster,
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
  single: boolean,
): Raster {
  const wasm = activeWasm();
  if (!wasm) {
    const refined =
      refineFiducialsOnRaster(source, markerQuad) ?? markerQuad;
    return warpRasterFromFiducials(
      source,
      refined,
      sheetWidth,
      sheetHeight,
      single,
    );
  }
  try {
    writeInputRgba(wasm, source.data);
    const ok = wasm.cv_refine_and_warp_fiducials(
      source.width,
      source.height,
      single ? 1 : 0,
      sheetWidth,
      sheetHeight,
      markerQuad[0].x,
      markerQuad[0].y,
      markerQuad[1].x,
      markerQuad[1].y,
      markerQuad[2].x,
      markerQuad[2].y,
      markerQuad[3].x,
      markerQuad[3].y,
    );
    if (!ok) throw new Error("WASM_WARP_FAILED");
    const resPtr = wasm.cv_result_f64_ptr();
    const dims = new Float64Array(wasm.memory.buffer, resPtr, 2);
    const outW = Math.round(dims[0]);
    const outH = Math.round(dims[1]);
    const byteLen = outW * outH * 4;
    const ptr = wasm.cv_output_ptr();
    const copy = new Uint8ClampedArray(byteLen);
    copy.set(new Uint8Array(wasm.memory.buffer, ptr, byteLen));
    return { width: outW, height: outH, data: copy };
  } catch {
    wasmFailed = true;
    const refined =
      refineFiducialsOnRaster(source, markerQuad) ?? markerQuad;
    return warpRasterFromFiducials(
      source,
      refined,
      sheetWidth,
      sheetHeight,
      single,
    );
  }
}

/** Drop-in accelerated Canvas warp from 4 fiducial centers with TS fallback. */
export function warpCanvasFromFiducialsFast(
  source: HTMLCanvasElement,
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
  single: boolean,
): HTMLCanvasElement {
  const wasm = activeWasm();
  if (!wasm) {
    return warpCanvasFromFiducials(
      source,
      markerQuad,
      sheetWidth,
      sheetHeight,
      single,
    );
  }
  try {
    const sctx = source.getContext("2d", { willReadFrequently: true });
    if (!sctx || !source.width || !source.height)
      throw new Error("อ่านภาพจากกล้องไม่ได้");
    const raw = sctx.getImageData(0, 0, source.width, source.height);
    writeInputRgba(wasm, raw.data);
    const ok = wasm.cv_refine_and_warp_fiducials(
      source.width,
      source.height,
      single ? 1 : 0,
      sheetWidth,
      sheetHeight,
      markerQuad[0].x,
      markerQuad[0].y,
      markerQuad[1].x,
      markerQuad[1].y,
      markerQuad[2].x,
      markerQuad[2].y,
      markerQuad[3].x,
      markerQuad[3].y,
    );
    if (!ok) throw new Error("WASM_WARP_FAILED");
    const dims = new Float64Array(
      wasm.memory.buffer,
      wasm.cv_result_f64_ptr(),
      2,
    );
    return copyOutputToCanvas(wasm, Math.round(dims[0]), Math.round(dims[1]));
  } catch {
    wasmFailed = true;
    return warpCanvasFromFiducials(
      source,
      markerQuad,
      sheetWidth,
      sheetHeight,
      single,
    );
  }
}

/**
 * Single-pass WASM refine + projective warp + QR orientation + 180° auto-rotation
 * inside linear memory before copying once to the output canvas.
 * Cascades to jsQR if `rqrr` does not decode a token, preserving 100% recall.
 */
export function warpAndOrientCanvasFromFiducialsFast(
  source: HTMLCanvasElement,
  markerQuad: Quad,
  sheetWidth: number,
  sheetHeight: number,
  single: boolean,
): {
  canvas: HTMLCanvasElement;
  token: string | null;
  rotated180: boolean;
  twoUp: boolean;
} {
  const wasm = activeWasm();
  if (!wasm) {
    const canvas = warpCanvasFromFiducials(
      source,
      markerQuad,
      sheetWidth,
      sheetHeight,
      single,
    );
    const qr = orientAndReadCanvasQr(canvas, single);
    return { canvas, ...qr };
  }
  try {
    const sctx = source.getContext("2d", { willReadFrequently: true });
    if (!sctx || !source.width || !source.height)
      throw new Error("อ่านภาพจากกล้องไม่ได้");
    const raw = sctx.getImageData(0, 0, source.width, source.height);
    writeInputRgba(wasm, raw.data);
    const ok = wasm.cv_refine_and_warp_fiducials(
      source.width,
      source.height,
      single ? 1 : 0,
      sheetWidth,
      sheetHeight,
      markerQuad[0].x,
      markerQuad[0].y,
      markerQuad[1].x,
      markerQuad[1].y,
      markerQuad[2].x,
      markerQuad[2].y,
      markerQuad[3].x,
      markerQuad[3].y,
    );
    if (!ok) throw new Error("WASM_WARP_FAILED");
    const dims = new Float64Array(
      wasm.memory.buffer,
      wasm.cv_result_f64_ptr(),
      2,
    );
    const outW = Math.round(dims[0]);
    const outH = Math.round(dims[1]);
    const found = wasm.cv_orient_and_read_qr(outW, outH, single ? 1 : 0, 1);
    const flags = new Float64Array(
      wasm.memory.buffer,
      wasm.cv_result_f64_ptr(),
      3,
    );
    const token = found ? readTokenString(wasm) || null : null;
    const rotated180 = Boolean(found && flags[1] > 0.5);
    const twoUp = Boolean(found && flags[2] > 0.5);
    const canvas = copyOutputToCanvas(wasm, outW, outH);
    if (token) return { canvas, token, rotated180, twoUp };
    // Cascade to jsQR so any edge-case QR readable by jsQR still succeeds.
    const fallbackQr = orientAndReadCanvasQr(canvas, single);
    return { canvas, ...fallbackQr };
  } catch {
    wasmFailed = true;
    const canvas = warpCanvasFromFiducials(
      source,
      markerQuad,
      sheetWidth,
      sheetHeight,
      single,
    );
    const qr = orientAndReadCanvasQr(canvas, single);
    return { canvas, ...qr };
  }
}

/** Drop-in accelerated flattened-sheet QR read + 180° orientation with jsQR cascade. */
export function orientAndReadFlattenedQrFast(
  image: Raster,
  single: boolean,
): ReturnType<typeof orientAndReadFlattenedQr> {
  const wasm = activeWasm();
  if (!wasm) return orientAndReadFlattenedQr(image, single);
  try {
    writeInputRgba(wasm, image.data);
    const found = wasm.cv_orient_and_read_qr(
      image.width,
      image.height,
      single ? 1 : 0,
      0,
    );
    if (!found) return orientAndReadFlattenedQr(image, single);
    const flags = new Float64Array(
      wasm.memory.buffer,
      wasm.cv_result_f64_ptr(),
      3,
    );
    const token = readTokenString(wasm) || null;
    if (!token) return orientAndReadFlattenedQr(image, single);
    const rotated180 = flags[1] > 0.5;
    const twoUp = flags[2] > 0.5;
    if (!rotated180) {
      return { token, raster: image, rotated180: false, twoUp };
    }
    const byteLen = image.width * image.height * 4;
    const inPtr = wasm.cv_input_ptr(byteLen);
    const rotated = new Uint8ClampedArray(byteLen);
    rotated.set(new Uint8Array(wasm.memory.buffer, inPtr, byteLen));
    return {
      token,
      raster: { width: image.width, height: image.height, data: rotated },
      rotated180: true,
      twoUp,
    };
  } catch {
    wasmFailed = true;
    return orientAndReadFlattenedQr(image, single);
  }
}

/** Drop-in accelerated Canvas QR read + 180° auto-rotation with jsQR cascade. */
export function orientAndReadCanvasQrFast(
  canvas: HTMLCanvasElement,
  single: boolean,
): ReturnType<typeof orientAndReadCanvasQr> {
  const wasm = activeWasm();
  if (!wasm) return orientAndReadCanvasQr(canvas, single);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !canvas.width || !canvas.height)
    return { token: null, rotated180: false, twoUp: false };
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const result = orientAndReadFlattenedQrFast(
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

/** Drop-in accelerated full+split page QR scan (`rqrr` first, `jsQR` fallback). */
export function readPageQrsFast(image: Raster): ReturnType<typeof readPageQrs> {
  const wasm = activeWasm();
  if (!wasm) return readPageQrs(image);
  try {
    writeInputRgba(wasm, image.data);
    const mask = wasm.cv_read_page_qrs(image.width, image.height);
    if (mask > 0) {
      const [whole, left, right] = readTokenString(wasm).split("\n");
      return {
        whole: whole || null,
        left: left || null,
        right: right || null,
      };
    }
    return readPageQrs(image);
  } catch {
    wasmFailed = true;
    return readPageQrs(image);
  }
}
