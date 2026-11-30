import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { captureFixture } from "./capture-fixture";
import {
  assessPaperQuality,
  detectLiveFiducials,
  refineFiducialsOnRaster,
  warpRasterFromFiducials,
} from "@/lib/omr/capture-quality";
import {
  detectLiveFiducialsFast,
  getActiveCvEngine,
  initCvEngineFromBytes,
  orientAndReadFlattenedQrFast,
  readPageQrsFast,
  refineAndWarpRasterFromFiducialsFast,
  releaseCvBuffers,
  resetCvEngineForTest,
  setCvEngineMode,
} from "@/lib/omr/cv-engine";
import { readOpticalMarks } from "@/lib/omr/detect-bubbles";
import { resolveGeometry, type SheetLayout } from "@/lib/omr/generate-template";
import {
  qrAlignmentError,
  readLockedQr,
  rotateRaster180,
  type Raster,
} from "@/lib/omr/scan-qr";

async function toRaster(buf: Buffer): Promise<Raster> {
  const { data, info } = await sharp(buf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
  };
}

async function buildCameraFrame(
  sheetPng: Buffer,
  frameW: number,
  frameH: number,
  sheetAspect: number,
  scaleRatio = 0.74,
) {
  const paperH = Math.round(frameH * scaleRatio);
  const paperW = Math.round(paperH * sheetAspect);
  const resized = await sharp(sheetPng).resize(paperW, paperH).png().toBuffer();
  const left = Math.round((frameW - paperW) / 2);
  const top = Math.round((frameH - paperH) / 2);
  const frame = await sharp({
    create: {
      width: frameW,
      height: frameH,
      channels: 4,
      background: { r: 52, g: 58, b: 64, alpha: 1 },
    },
  })
    .composite([{ input: resized, left, top }])
    .png()
    .toBuffer();
  return toRaster(frame);
}

describe("Rust WASM CV engine parity and fallback safety", () => {
  let wasmBytes: Buffer;

  beforeAll(async () => {
    wasmBytes = await readFile(
      resolve(process.cwd(), "public/omr-assets/omr-cv.wasm"),
    );
    resetCvEngineForTest();
    const active = await initCvEngineFromBytes(wasmBytes);
    expect(active).toBe("rust-wasm");
    expect(getActiveCvEngine()).toBe("rust-wasm");
  });

  afterAll(() => {
    resetCvEngineForTest();
  });

  it("matches TypeScript fiducial detection corners within sub-pixel tolerance", async () => {
    const fixture = await captureFixture({ questionCount: 20, choiceCount: 4 });
    const cam = await buildCameraFrame(fixture.image, 640, 853, 148.5 / 210);

    const tsRes = detectLiveFiducials(cam, true);
    const wasmRes = detectLiveFiducialsFast(cam, true);

    expect(tsRes.count).toBe(4);
    expect(wasmRes.count).toBe(4);
    expect(tsRes.quad).not.toBeNull();
    expect(wasmRes.quad).not.toBeNull();

    for (let i = 0; i < 4; i++) {
      const a = tsRes.quad![i];
      const b = wasmRes.quad![i];
      const diffPx = Math.hypot((a.x - b.x) * cam.width, (a.y - b.y) * cam.height);
      expect(diffPx).toBeLessThan(0.5);
    }
  });

  it("warps every print geometry (v2-v7) cleanly into optical reads matching TypeScript", async () => {
    const cases: Array<{ name: string; overrides: Partial<SheetLayout>; single: boolean }> = [
      { name: "classic (v2)", overrides: { printStyle: "classic", questionCount: 20, choiceCount: 4 }, single: true },
      { name: "compact (v3)", overrides: { printStyle: "compact", questionCount: 20, choiceCount: 4 }, single: true },
      { name: "school (v4)", overrides: { printStyle: "school", questionCount: 20, choiceCount: 4 }, single: true },
      { name: "school-v2 (v5)", overrides: { printStyle: "school-v2", questionCount: 20, choiceCount: 4 }, single: true },
      { name: "school-grid (v6)", overrides: { printStyle: "school-grid", questionCount: 48, choiceCount: 5 }, single: true },
      { name: "school-grid-portrait (v7)", overrides: { printStyle: "school-grid-portrait", paperMode: "full", questionCount: 60, choiceCount: 5 }, single: true },
    ];

    for (const testCase of cases) {
      const { image, template } = await captureFixture(testCase.overrides, "02074");
      const g = resolveGeometry(template.layout_json);
      const cam = await buildCameraFrame(
        image,
        1200,
        1600,
        g.sheetWidth / g.sheetHeight,
        0.74,
      );

      const fid = detectLiveFiducialsFast(cam, testCase.single);
      expect(fid.quad, `fiducials missing for ${testCase.name}`).not.toBeNull();

      const refinedTs = refineFiducialsOnRaster(cam, fid.quad!) ?? fid.quad!;
      const warpedTs = warpRasterFromFiducials(
        cam,
        refinedTs,
        g.sheetWidth,
        g.sheetHeight,
        testCase.single,
      );
      const warpedWasm = refineAndWarpRasterFromFiducialsFast(
        cam,
        fid.quad!,
        g.sheetWidth,
        g.sheetHeight,
        testCase.single,
      );

      expect(warpedWasm.width).toBe(warpedTs.width);
      expect(warpedWasm.height).toBe(warpedTs.height);
      expect(
        assessPaperQuality(warpedWasm, template, testCase.single),
        `quality gate failed for ${testCase.name}`,
      ).toBeNull();

      const qr = readLockedQr(warpedWasm, template);
      expect(qr?.token).toBe(template.set_token);
      expect(qrAlignmentError(warpedWasm, template, qr!)).toBeNull();

      const omrTs = readOpticalMarks(warpedTs, template);
      const omrWasm = readOpticalMarks(warpedWasm, template);
      expect(omrWasm.studentCode).toBe("02074");
      expect(omrWasm.studentCode).toBe(omrTs.studentCode);
      expect(omrWasm.answers.map((a) => a.choice)).toEqual(
        omrTs.answers.map((a) => a.choice),
      );
    }
  });

  it("decodes upright, 180-degree rotated, and 2-up A4 QR sheets cleanly", async () => {
    const half = await captureFixture({ questionCount: 20, choiceCount: 4 });
    const rasterHalf = await toRaster(half.image);

    const upright = orientAndReadFlattenedQrFast(rasterHalf, true);
    expect(upright.token).toBe(half.template.set_token);
    expect(upright.rotated180).toBe(false);

    const invertedInput = rotateRaster180(rasterHalf);
    const inverted = orientAndReadFlattenedQrFast(invertedInput, true);
    expect(inverted.token).toBe(half.template.set_token);
    expect(inverted.rotated180).toBe(true);
    expect(readOpticalMarks(inverted.raster, half.template).studentCode).toBe("02074");

    const twoUpBuf = await sharp({
      create: {
        width: 1800,
        height: 1273,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .composite([
        { input: half.image, left: 0, top: 0 },
        { input: half.image, left: 900, top: 0 },
      ])
      .png()
      .toBuffer();
    const rasterTwoUp = await toRaster(twoUpBuf);

    const pageQrs = readPageQrsFast(rasterTwoUp);
    expect(pageQrs.left).toBe(half.template.set_token);
    expect(pageQrs.right).toBe(half.template.set_token);

    const twoUpOrient = orientAndReadFlattenedQrFast(rasterTwoUp, false);
    expect(twoUpOrient.token).toBe(half.template.set_token);
    expect(twoUpOrient.twoUp).toBe(true);
    expect(twoUpOrient.rotated180).toBe(false);
  });

  it("supports instant TS rollback, buffer cleanup, and corrupted-WASM fallback", async () => {
    const half = await captureFixture({ questionCount: 20, choiceCount: 4 });
    const cam = await buildCameraFrame(half.image, 640, 853, 148.5 / 210);

    // Release scratch buffers and verify WASM still works cleanly afterward.
    releaseCvBuffers();
    expect(detectLiveFiducialsFast(cam, true).count).toBe(4);

    // Explicit TS rollback mode
    setCvEngineMode("ts");
    expect(getActiveCvEngine()).toBe("ts");
    expect(detectLiveFiducialsFast(cam, true).count).toBe(4);

    // Corrupted WASM bytes safely fall back to TS without throwing
    resetCvEngineForTest();
    const bad = await initCvEngineFromBytes(new Uint8Array([0, 1, 2, 3]));
    expect(bad).toBe("ts");
    expect(getActiveCvEngine()).toBe("ts");
    expect(detectLiveFiducialsFast(cam, true).count).toBe(4);

    // Restore valid WASM for clean teardown
    resetCvEngineForTest();
    expect(await initCvEngineFromBytes(wasmBytes)).toBe("rust-wasm");
  });
});
