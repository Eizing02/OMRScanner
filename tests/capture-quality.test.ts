import { describe, expect, it } from "vitest";
import {
  captureGeometry,
  advanceCaptureStability,
  luminanceQuality,
  assessPaperQuality,
  alignRasterMarkers,
  detectLiveFiducials,
  fiducialSourceResolutionError,
  warpRasterFromFiducials,
} from "@/lib/omr/capture-quality";
import { orientAndReadFlattenedQr } from "@/lib/omr/scan-qr";
import { readOpticalMarks } from "@/lib/omr/detect-bubbles";
import type { SheetLayout } from "@/lib/omr/generate-template";
import sharp from "sharp";
import { captureFixture, defocusIdColumn } from "./capture-fixture";
import type { Quad } from "@/lib/omr/camera-geometry";
const a4: Quad = [
  { x: 0.1, y: 0.05 },
  { x: 0.9, y: 0.05 },
  { x: 0.9, y: 0.95 },
  { x: 0.1, y: 0.95 },
];
describe("auto-capture gates (heuristics, not physical accuracy claims)", () => {
  it("accepts printed QR/markers, rejects missing markers, wrong QR and blurred answer regions", async () => {
    const { image, template } = await captureFixture();
    const raster = async (buffer: Buffer) => {
      const { data, info } = await sharp(buffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
    };
    const paper = await raster(image);
    expect(assessPaperQuality(paper, template, true)).toBeNull();
    expect(
      assessPaperQuality(
        paper,
        { ...template, set_token: `SAS2:${"0".repeat(64)}` },
        true,
      ),
    ).toContain("QR");
    const missing = await sharp(image)
      .composite([
        {
          input: {
            create: { width: 30, height: 30, channels: 4, background: "white" },
          },
          left: 30,
          top: 30,
        },
      ])
      .png()
      .toBuffer();
    expect(assessPaperQuality(await raster(missing), template, true)).toContain(
      "จุดดำ",
    );
    const bottom = await sharp(image)
      .extract({ left: 0, top: 425, width: 900, height: 730 })
      .blur(10)
      .png()
      .toBuffer();
    const blurred = await sharp(image)
      .composite([{ input: bottom, left: 0, top: 425 }])
      .png()
      .toBuffer();
    expect(assessPaperQuality(await raster(blurred), template, true)).toContain(
      "คำตอบยังไม่ชัด",
    );
  });
  it.each([
    { printStyle: "school-v2", paperMode: "auto" },
    { printStyle: "school-grid", paperMode: "auto" },
    { printStyle: "school-grid-portrait", paperMode: "full" },
  ] satisfies Partial<SheetLayout>[])(
    "requires sharp printed ID bubbles even when QR and answers are clear on $printStyle",
    async (layout) => {
      const { image, template } = await captureFixture(layout);
      const blurred = await defocusIdColumn(image, template, 4);
      const jpeg = await sharp(blurred).jpeg({ quality: 85 }).toBuffer();
      const { data, info } = await sharp(jpeg)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const paper = {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
      const read = readOpticalMarks(paper, template);
      expect(read.studentCode).toBeNull();
      expect(read.digits.map((digit) => digit.value)).toEqual([
        0, 2, 0, 7, null,
      ]);
      expect(read.answers.every((answer) => answer.state === "valid")).toBe(true);
      expect(assessPaperQuality(paper, template, true)).toContain(
        "รหัสนักเรียนยังไม่ชัด",
      );
    },
  );
  it("accepts a sharp sheet with an unmarked ID for teacher review", async () => {
    const { image, template } = await captureFixture({}, "");
    const { data, info } = await sharp(image)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const paper = {
      width: info.width,
      height: info.height,
      data: new Uint8ClampedArray(data),
    };
    expect(readOpticalMarks(paper, template).studentCode).toBeNull();
    expect(assessPaperQuality(paper, template, true)).toBeNull();
  });
  it("requires correct paper shape, all corners inside frame and enough native pixels", () => {
    expect(captureGeometry(a4, 1920, 1200, false)).toBeNull();
    expect(captureGeometry(a4, 1920, 1200, true)).toContain("ขนาน");
    expect(captureGeometry(a4, 640, 400, false)).toContain("ละเอียด");
    expect(
      captureGeometry(
        [{ x: 0, y: 0 }, ...a4.slice(1)] as Quad,
        1920,
        1200,
        false,
      ),
    ).toContain("4 มุม");
  });
  it.each([
    [148.5, 210],
    [210, 297],
    [297, 210],
  ])(
    "checks detail in the source frame for %s × %s mm even when the warp upsizes it",
    (sheetWidth, sheetHeight) => {
      const width = 1200;
      const height = 1600;
      const markers = (pixelsPerMm: number): Quad => {
        const x = ((sheetWidth - 15) * pixelsPerMm) / width / 2;
        const y = ((sheetHeight - 15) * pixelsPerMm) / height / 2;
        return [
          { x: 0.5 - x, y: 0.5 - y },
          { x: 0.5 + x, y: 0.5 - y },
          { x: 0.5 + x, y: 0.5 + y },
          { x: 0.5 - x, y: 0.5 + y },
        ];
      };
      expect(
        fiducialSourceResolutionError(
          markers(2.5),
          width,
          height,
          sheetWidth,
          sheetHeight,
        ),
      ).toContain("ขยับกล้อง");
      expect(
        fiducialSourceResolutionError(
          markers(3.6),
          width,
          height,
          sheetWidth,
          sheetHeight,
        ),
      ).toBeNull();
    },
  );
  it("requires five consecutive eligible stable frames, resets on motion or missing QR/quality, and caps progress", () => {
    let progress = 0;
    for (let i = 0; i < 5; i++)
      progress = advanceCaptureStability(progress, 0.005, true);
    expect(progress).toBe(5);
    expect(advanceCaptureStability(progress, 0.03, true)).toBe(0);
    expect(advanceCaptureStability(progress, 0, false)).toBe(0);
    expect(advanceCaptureStability(progress, 0, true)).toBe(5);
  });
  it("separates blank/flat blurry frames from sharp printed contrast and detects low light", () => {
    const raster = (draw: (x: number, y: number) => number) => ({
      width: 120,
      height: 120,
      data: Uint8ClampedArray.from({ length: 120 * 120 * 4 }, (_, i) =>
        i % 4 === 3
          ? 255
          : draw(Math.floor(i / 4) % 120, Math.floor(i / 4 / 120)),
      ),
    });
    expect(luminanceQuality(raster(() => 255)).sharpness).toBe(0);
    expect(
      luminanceQuality(
        raster((x, y) => (x % 10 === 0 || y % 10 === 0 ? 0 : 255)),
      ).sharpness,
    ).toBeGreaterThan(35);
    expect(luminanceQuality(raster(() => 80)).brightness).toBeLessThan(145);
  });
  it("re-aligns a shifted/tilted sheet using the 4 corner markers without altering server reader thresholds", async () => {
    const { image, template } = await captureFixture();
    const toRaster = async (buffer: Buffer) => {
      const { data, info } = await sharp(buffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
    };
    // Shift the warped sheet by 22px (~3.6mm) in X and 18px (~3.0mm) in Y:
    // without 4-marker refinement, marker and bubble coordinates miss completely.
    const shiftedBuf = await sharp({
      create: {
        width: 900,
        height: 1273,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .composite([{ input: image, left: 22, top: 18 }])
      .png()
      .toBuffer();
    const misaligned = await toRaster(shiftedBuf);
    expect(assessPaperQuality(misaligned, template, true)).toContain("จุดดำ");
    expect(() => readOpticalMarks(misaligned, template)).toThrow("จุดจัดแนว");

    const refined = alignRasterMarkers(misaligned, template, true);
    expect(refined.aligned).toBe(true);
    expect(assessPaperQuality(refined.raster, template, true)).toBeNull();
    const read = readOpticalMarks(refined.raster, template);
    expect(read.studentCode).toBe("02074");
    expect(
      read.answers.every((a) => a.choice === "A" && a.state === "valid"),
    ).toBe(true);

    // Missing marker must never be hallucinated.
    const missing = await sharp(shiftedBuf)
      .composite([
        {
          input: {
            create: { width: 55, height: 55, channels: 4, background: "white" },
          },
          left: 40,
          top: 40,
        },
      ])
      .png()
      .toBuffer();
    const missingRefined = alignRasterMarkers(
      await toRaster(missing),
      template,
      true,
    );
    expect(missingRefined.aligned).toBe(false);
    expect(assessPaperQuality(missingRefined.raster, template, true)).toContain(
      "จุดดำ",
    );
  });
  it("locks 4 corner fiducials on a white paper stack (92% Fit-to-Page) and auto-corrects 180° upside-down sheets", async () => {
    const { image, template } = await captureFixture();
    const toRaster = async (buffer: Buffer) => {
      const { data, info } = await sharp(buffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
    };

    // Simulate a 92%-scaled ("Fit to Page") sheet resting on a white stack of papers,
    // rotated 180° upside down — zero outer paper-edge contrast!
    const shrunkInverted = await sharp(image)
      .rotate(180)
      .resize(Math.round(900 * 0.92), Math.round(1273 * 0.92))
      .png()
      .toBuffer();
    const sceneBuf = await sharp({
      create: {
        width: 1200,
        height: 1600,
        channels: 4,
        background: { r: 248, g: 248, b: 248, alpha: 1 },
      },
    })
      .composite([{ input: shrunkInverted, left: 186, top: 214 }])
      .png()
      .toBuffer();

    const liveFrame = await toRaster(sceneBuf);
    const fiducials = detectLiveFiducials(liveFrame, true);
    expect(fiducials.count).toBe(4);
    expect(fiducials.quad).not.toBeNull();

    const flattened = warpRasterFromFiducials(
      liveFrame,
      fiducials.quad!,
      148.5,
      210,
      true,
    );
    const oriented = orientAndReadFlattenedQr(flattened, true);
    expect(oriented.token).toBe(template.set_token);
    expect(oriented.rotated180).toBe(true);
    expect(assessPaperQuality(oriented.raster, template, true)).toBeNull();

    const read = readOpticalMarks(oriented.raster, template);
    expect(read.studentCode).toBe("02074");
    expect(
      read.answers.every((a) => a.choice === "A" && a.state === "valid"),
    ).toBe(true);
  });
  it("handles diverse capture modes: full/tight screenshots, 3D perspective skew, roll tilt, zoom in/out, shadow gradient, and 2-up A4", async () => {
    const { image, template } = await captureFixture({}, "02074");
    const { image: rightSheet } = await captureFixture({}, "00005");
    const toRaster = async (buffer: Buffer) => {
      const { data, info } = await sharp(buffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
    };
    const baseSheet = await toRaster(image);

    const verifySingleCapture = (scene: {
      width: number;
      height: number;
      data: Uint8ClampedArray;
    }) => {
      const fid = detectLiveFiducials(scene, true);
      expect(fid.count).toBe(4);
      expect(fid.quad).not.toBeNull();
      const flat = warpRasterFromFiducials(scene, fid.quad!, 148.5, 210, true);
      const qr = orientAndReadFlattenedQr(flat, true);
      expect(qr.token).toBe(template.set_token);
      expect(assessPaperQuality(qr.raster, template, true)).toBeNull();
      const marks = readOpticalMarks(qr.raster, template);
      expect(marks.studentCode).toBe("02074");
      expect(
        marks.answers.every((a) => a.choice === "A" && a.state === "valid"),
      ).toBe(true);
    };

    // 1. Direct full-bleed PDF screenshot (no outer desk background at all)
    verifySingleCapture(baseSheet);

    // 2. Tightly-cropped screenshot (outer 24px / ~4mm white margin trimmed off all 4 sides!)
    const tightCrop = await sharp(image)
      .extract({ left: 24, top: 24, width: 900 - 48, height: 1273 - 48 })
      .png()
      .toBuffer();
    verifySingleCapture(await toRaster(tightCrop));

    // 3. Close-up shot (~95% of camera frame)
    const closeUp = await sharp({
      create: {
        width: 950,
        height: 1340,
        channels: 4,
        background: { r: 42, g: 52, b: 65, alpha: 1 },
      },
    })
      .composite([{ input: image, left: 25, top: 33 }])
      .jpeg({ quality: 85 })
      .toBuffer();
    verifySingleCapture(await toRaster(closeUp));

    // 4. Zoomed-out handheld portrait phone shot (~56% width on 1080×1920)
    const zoomedOutSheet = await sharp(image).resize(620, 877).png().toBuffer();
    const zoomedOut = await sharp({
      create: {
        width: 1080,
        height: 1920,
        channels: 4,
        background: { r: 235, g: 232, b: 225, alpha: 1 },
      },
    })
      .composite([{ input: zoomedOutSheet, left: 230, top: 520 }])
      .jpeg({ quality: 85 })
      .toBuffer();
    verifySingleCapture(await toRaster(zoomedOut));

    // 5. Roll-rotated shot (+12° tilt on light desk)
    const rotatedSheet = await sharp(image)
      .rotate(12, { background: { r: 230, g: 234, b: 240, alpha: 1 } })
      .png()
      .toBuffer();
    const rotMeta = await sharp(rotatedSheet).metadata();
    const rotatedScene = await sharp({
      create: {
        width: (rotMeta.width ?? 1160) + 160,
        height: (rotMeta.height ?? 1440) + 160,
        channels: 4,
        background: { r: 230, g: 234, b: 240, alpha: 1 },
      },
    })
      .composite([{ input: rotatedSheet, left: 80, top: 80 }])
      .png()
      .toBuffer();
    verifySingleCapture(await toRaster(rotatedScene));

    // 6. 3D Perspective trapezoid skew + uneven phone shadow gradient across bottom-right!
    const camW = 1200,
      camH = 1600;
    const camData = new Uint8ClampedArray(camW * camH * 4);
    // Sheet corners in camera: top narrower & tilted, bottom wider
    const dst: Quad = [
      { x: 0.19 * camW, y: 0.13 * camH },
      { x: 0.82 * camW, y: 0.16 * camH },
      { x: 0.91 * camW, y: 0.89 * camH },
      { x: 0.09 * camW, y: 0.86 * camH },
    ];
    // Inverse homography from camera pixel (cx, cy) -> sheet (u, v) in [0,1]^2
    const [q0, q1, q2, q3] = dst;
    const dx1 = q1.x - q2.x,
      dx2 = q3.x - q2.x,
      dx3 = q0.x - q1.x + q2.x - q3.x;
    const dy1 = q1.y - q2.y,
      dy2 = q3.y - q2.y,
      dy3 = q0.y - q1.y + q2.y - q3.y;
    const det = dx1 * dy2 - dx2 * dy1;
    const hg = (dx3 * dy2 - dx2 * dy3) / det,
      hh = (dx1 * dy3 - dx3 * dy1) / det;
    const m = [
      [q1.x - q0.x + hg * q1.x, q3.x - q0.x + hh * q3.x, q0.x],
      [q1.y - q0.y + hg * q1.y, q3.y - q0.y + hh * q3.y, q0.y],
      [hg, hh, 1],
    ];
    const invDet =
      m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
      m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
      m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const inv = [
      [
        (m[1][1] * m[2][2] - m[1][2] * m[2][1]) / invDet,
        (m[0][2] * m[2][1] - m[0][1] * m[2][2]) / invDet,
        (m[0][1] * m[1][2] - m[0][2] * m[1][1]) / invDet,
      ],
      [
        (m[1][2] * m[2][0] - m[1][0] * m[2][2]) / invDet,
        (m[0][0] * m[2][2] - m[0][2] * m[2][0]) / invDet,
        (m[0][2] * m[1][0] - m[0][0] * m[1][2]) / invDet,
      ],
      [
        (m[1][0] * m[2][1] - m[1][1] * m[2][0]) / invDet,
        (m[0][1] * m[2][0] - m[0][0] * m[2][1]) / invDet,
        (m[0][0] * m[1][1] - m[0][1] * m[1][0]) / invDet,
      ],
    ];
    for (let y = 0; y < camH; y++) {
      for (let x = 0; x < camW; x++) {
        const w = inv[2][0] * x + inv[2][1] * y + inv[2][2];
        const u = (inv[0][0] * x + inv[0][1] * y + inv[0][2]) / w;
        const v = (inv[1][0] * x + inv[1][1] * y + inv[1][2]) / w;
        const shade = 1 - 0.28 * ((x / camW + y / camH) / 2); // 100% -> 72% shadow gradient
        const outIdx = (y * camW + x) * 4;
        if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
          const sx = Math.min(
            baseSheet.width - 1,
            Math.round(u * (baseSheet.width - 1)),
          );
          const sy = Math.min(
            baseSheet.height - 1,
            Math.round(v * (baseSheet.height - 1)),
          );
          const sIdx = (sy * baseSheet.width + sx) * 4;
          camData[outIdx] = Math.round(baseSheet.data[sIdx] * shade);
          camData[outIdx + 1] = Math.round(baseSheet.data[sIdx + 1] * shade);
          camData[outIdx + 2] = Math.round(baseSheet.data[sIdx + 2] * shade);
          camData[outIdx + 3] = 255;
        } else {
          camData[outIdx] =
            camData[outIdx + 1] =
            camData[outIdx + 2] =
              Math.round(238 * shade);
          camData[outIdx + 3] = 255;
        }
      }
    }
    verifySingleCapture({ width: camW, height: camH, data: camData });

    // 7. Uncut 2-up landscape A4 sheet (both students 02074 and 00005 side-by-side)
    const twoUpPage = await sharp({
      create: {
        width: 1800,
        height: 1273,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .composite([
        { input: image, left: 0, top: 0 },
        { input: rightSheet, left: 900, top: 0 },
      ])
      .png()
      .toBuffer();
    const twoUpScene = await sharp({
      create: {
        width: 2100,
        height: 1500,
        channels: 4,
        background: { r: 242, g: 242, b: 242, alpha: 1 },
      },
    })
      .composite([{ input: twoUpPage, left: 150, top: 113 }])
      .png()
      .toBuffer();
    const twoUpRaster = await toRaster(twoUpScene);
    const twoUpFid = detectLiveFiducials(twoUpRaster, false);
    expect(twoUpFid.count).toBe(4);
    expect(twoUpFid.quad).not.toBeNull();
    const twoUpFlat = warpRasterFromFiducials(
      twoUpRaster,
      twoUpFid.quad!,
      297,
      210,
      false,
    );
    const twoUpQr = orientAndReadFlattenedQr(twoUpFlat, false);
    expect(twoUpQr.token).toBe(template.set_token);
    expect(twoUpQr.twoUp).toBe(true);
    expect(assessPaperQuality(twoUpQr.raster, template, false)).toBeNull();
  });
});
