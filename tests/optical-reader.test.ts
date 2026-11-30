import { describe, it, expect } from "vitest";
import sharp from "sharp";
import QRCode from "qrcode";
import { readFile } from "node:fs/promises";
import { classifyFills, readOpticalMarks } from "@/lib/omr/detect-bubbles";
import { rasterRegion, readSetQr, type Raster } from "@/lib/omr/scan-qr";
import {
  defaultLayout,
  compileOmrTemplate,
  resolveGeometry,
  layoutSchema,
} from "@/lib/omr/generate-template";
import { createSetIdentity } from "@/lib/omr/qr";
import type { LockedScanTemplate } from "@/types/scan";
import { captureFixture } from "./capture-fixture";
function fixture(full = false, questionCount = 20, choiceCount: 4 | 5 = 4) {
  const layout = {
      ...defaultLayout,
      questionCount,
      choiceCount,
      paperMode: full ? ("full" as const) : ("auto" as const),
    },
    g = resolveGeometry(layout),
    omr = compileOmrTemplate(layout);
  const width = full ? 1800 : 900,
    height = Math.round((width * 210) / g.sheetWidth),
    data = new Uint8ClampedArray(width * height * 4).fill(255);
  const image = { width, height, data },
    scale = width / g.sheetWidth;
  const disk = (x: number, y: number, r: number) => {
    for (
      let py = Math.floor((y - r) * scale);
      py <= Math.ceil((y + r) * scale);
      py++
    )
      for (
        let px = Math.floor((x - r) * scale);
        px <= Math.ceil((x + r) * scale);
        px++
      )
        if ((px / scale - x) ** 2 + (py / scale - y) ** 2 <= r * r) {
          const pos = (py * width + px) * 4;
          data[pos] = data[pos + 1] = data[pos + 2] = 0;
        }
  };
  for (const m of g.markers) disk(m.x + 1.5, m.y + 1.5, 1.2);
  for (const b of omr.centersMm.id)
    if ("02074"[b.digit] === String(b.value)) disk(b.x, b.y, 1.8);
  return {
    image,
    disk,
    template: { layout_json: layout, omr_json: omr } as LockedScanTemplate,
  };
}
describe("optical reader and QR", () => {
  it("classifies blank, multiple, weak and close marks without guessing", () => {
    expect(classifyFills([0, 4, 8, 19]).state).toBe("blank");
    expect(classifyFills([55, 56, 1, 0]).state).toBe("multiple");
    expect(classifyFills([54, 2, 0, 1]).state).toBe("ambiguous");
    expect(classifyFills([60, 50, 1, 0]).state).toBe("ambiguous");
    expect(classifyFills([90, 2, 3, 1])).toMatchObject({
      state: "valid",
      index: 0,
    });
  });
  it("preserves 02074 and uses locked centers for full/half layouts", () => {
    for (const [full, count, choices] of [
      [false, 20, 4],
      [true, 20, 4],
      [true, 60, 5],
    ] as const) {
      const f = fixture(full, count, choices),
        b = f.template.omr_json.centersMm.answers.find(
          (b) => b.question === 3 && b.option === 2,
        )!;
      f.disk(b.x, b.y, 1.8);
      const read = readOpticalMarks(f.image, f.template);
      expect(read.studentCode).toBe("02074");
      expect(read.answers).toHaveLength(count);
      expect(read.answers[2]).toMatchObject({ choice: "C", state: "valid" });
      expect(read.answers[0].state).toBe("blank");
    }
  });
  it("rejects an arbitrary crop or missing registration marker", () => {
    const f = fixture();
    expect(() =>
      readOpticalMarks({ ...f.image, width: 1800 }, f.template),
    ).toThrow("สัดส่วน");
    f.image.data.fill(255);
    expect(() => readOpticalMarks(f.image, f.template)).toThrow("จุดจัดแนว");
  });
  it("decodes actual QR pixels, rejects unrelated payloads, supports rotation", async () => {
    const identity = await createSetIdentity(defaultLayout);
    for (const text of [identity.token, "https://example.com"]) {
      const png = await QRCode.toBuffer(text, { width: 420, margin: 4 });
      const { data, info } = await sharp(png)
        .rotate(90)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(
        readSetQr({
          width: info.width,
          height: info.height,
          data: new Uint8ClampedArray(data),
        }),
      ).toBe(text === identity.token ? text : null);
    }
  });
  it("keeps old geometry separate from the new print identity", async () => {
    const classic = layoutSchema.parse({
        ...defaultLayout,
        printStyle: "classic",
      }),
      compact = { ...defaultLayout, printStyle: "compact" as const };
    expect(compileOmrTemplate(classic).geometryVersion).toBe(2);
    expect(compileOmrTemplate(compact).geometryVersion).toBe(3);
    expect(
      compileOmrTemplate({ ...defaultLayout, printStyle: "school" })
        .geometryVersion,
    ).toBe(4);
    expect(compileOmrTemplate(defaultLayout).geometryVersion).toBe(5);
    expect(compileOmrTemplate(defaultLayout).centersMm).toEqual(
      compileOmrTemplate(compact).centersMm,
    );
    expect((await createSetIdentity(defaultLayout)).token).not.toBe(
      (await createSetIdentity(compact)).token,
    );
    expect((await createSetIdentity(classic)).token).not.toBe(
      (await createSetIdentity(compact)).token,
    );
  });
  it("reads student ID and answers under shadow gradient and slight alignment shift", async () => {
    for (const overrides of [
      { printStyle: "school-v2" as const, paperMode: "auto" as const },
      { printStyle: "school-grid" as const, paperMode: "auto" as const },
      { printStyle: "school-grid-portrait" as const, paperMode: "full" as const },
    ]) {
      const { image, template } = await captureFixture(overrides, "02074");
      const { data, info } = await sharp(image)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      // 1) Heavy left-side hand/phone shadow (paper luminance ~115 on ID side, ~240 on right)
      const shadowed = new Uint8ClampedArray(data);
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          const factor = 0.45 + 0.5 * (x / info.width);
          const idx = (y * info.width + x) * 4;
          shadowed[idx] = Math.round(shadowed[idx] * factor);
          shadowed[idx + 1] = Math.round(shadowed[idx + 1] * factor);
          shadowed[idx + 2] = Math.round(shadowed[idx + 2] * factor);
        }
      }
      const shadowRead = readOpticalMarks(
        { width: info.width, height: info.height, data: shadowed },
        template,
      );
      expect(shadowRead.studentCode).toBe("02074");
      expect(
        shadowRead.answers.every((a) => a.state === "valid" && a.choice === "A"),
      ).toBe(true);

      // 2) Residual ~0.9 mm horizontal and ~0.8 mm vertical alignment shift
      const g = resolveGeometry(template.layout_json);
      const dx = Math.round(0.9 * (info.width / g.sheetWidth));
      const dy = Math.round(0.8 * (info.height / g.sheetHeight));
      const shifted = new Uint8ClampedArray(info.width * info.height * 4).fill(
        255,
      );
      for (let y = 0; y < info.height; y++) {
        const sy = y - dy;
        if (sy < 0 || sy >= info.height) continue;
        for (let x = 0; x < info.width; x++) {
          const sx = x - dx;
          if (sx < 0 || sx >= info.width) continue;
          const src = (sy * info.width + sx) * 4;
          const dst = (y * info.width + x) * 4;
          shifted[dst] = data[src];
          shifted[dst + 1] = data[src + 1];
          shifted[dst + 2] = data[src + 2];
          shifted[dst + 3] = 255;
        }
      }
      const shiftRead = readOpticalMarks(
        { width: info.width, height: info.height, data: shifted },
        template,
      );
      expect(shiftRead.studentCode).toBe("02074");
      expect(
        shiftRead.answers.every((a) => a.state === "valid" && a.choice === "A"),
      ).toBe(true);
    }
  });
  it.runIf(process.env.PRINT_QA_ARTIFACTS === "true")(
    "reads real PDF rasterized Thai letters as blank; identifies both students",
    async () => {
      const bytes = await readFile("tmp/pdfs/personalized-20.png");
      const { data, info } = await sharp(bytes)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const raster: Raster = {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data),
      };
      const layout = {
        ...defaultLayout,
        school: "โรงเรียนกุงแก้ววิทยาคาร",
        logo: null,
      };
      const template = {
        layout_json: layout,
        omr_json: compileOmrTemplate(layout),
      } as LockedScanTemplate;
      for (let slot = 0; slot < 2; slot++) {
        const image = rasterRegion(
          raster,
          slot * Math.floor(raster.width / 2),
          Math.floor(raster.width / 2),
        );
        const read = readOpticalMarks(image, template);
        expect(read.studentCode).toBe(slot ? "00005" : "02074");
        expect(read.answers.map((a) => a.state)).toEqual(
          Array(20).fill("blank"),
        );
        expect(readSetQr(image)).toMatch(/^SAS2:/);
      }
    },
  );
});
