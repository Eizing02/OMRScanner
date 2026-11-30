import { expect, it } from "vitest";
import sharp from "sharp";
import { readOpticalMarks } from "@/lib/omr/detect-bubbles";
import {
  compileOmrTemplate,
  defaultLayout,
  resolveGeometry,
} from "@/lib/omr/generate-template";
import {
  alignEvidenceBubbles,
  evidenceAlignment,
  evidenceLeaf,
} from "@/lib/omr/scan-evidence";
import { rasterRegion, type Raster } from "@/lib/omr/scan-qr";
import type { LockedScanTemplate } from "@/types/scan";

// Controlled photographs of a digital sheet model. Expected centers come
// from the test projection, independently of the app's marker calibration.
type Shot = {
  width: number;
  sourceScale: number;
  blur: number;
  tilt: number;
  shift: number;
  dim?: boolean;
  missingCorners?: boolean;
  missingAnswerPrint?: boolean;
  internalDrift?: number;
};
function template(questions: number, full = false): LockedScanTemplate {
  const layout = {
    ...defaultLayout,
    printStyle: full
      ? ("school-grid-portrait" as const)
      : ("school-grid" as const),
    paperMode: full ? ("full" as const) : ("auto" as const),
    choiceCount: 5 as const,
    questionCount: questions,
  };
  return {
    id: "",
    exam_id: "",
    exam_version_id: "",
    set_token: "",
    layout_json: layout,
    omr_json: compileOmrTemplate(layout),
  };
}
async function simulate(t: LockedScanTemplate, code: string, shot: Shot) {
  const g = resolveGeometry(t.layout_json);
  const width = shot.width;
  const height = Math.round((900 / g.sheetWidth) * g.sheetHeight);
  const project = (x: number, y: number) => {
    const u = x / g.sheetWidth - 0.5,
      v = y / g.sheetHeight - 0.5;
    const perspective = 1 + shot.tilt * (0.7 * u - 0.5 * v);
    return {
      x: width * (0.5 + u / perspective) + shot.shift + 110 * shot.tilt * v,
      y: height * (0.5 + v / perspective) - shot.shift / 2 - 90 * shot.tilt * u,
    };
  };
  const point = (x: number, y: number) => {
    const localShift =
      (shot.internalDrift ?? 0) * Math.sin((Math.PI * y) / g.sheetHeight);
    const projected = project(x, y);
    return { x: projected.x + localShift, y: projected.y - localShift / 2 };
  };
  const polygon = (points: { x: number; y: number }[]) =>
    points.map(({ x, y }) => `${x},${y}`).join(" ");
  const paper = shot.dim ? "#c5bba5" : "#fbfaf8";
  const ink = shot.dim ? "#242424" : "#161616";
  const corners = g.markers.map(({ x, y }, index) =>
    shot.missingCorners && index === 1
      ? ""
      : `<polygon points="${polygon([project(x, y), project(x + 3, y), project(x + 3, y + 3), project(x, y + 3)])}" fill="${ink}"/>`,
  );
  const bubble = (x: number, y: number, filled: boolean) =>
    `<polygon points="${polygon(
      Array.from({ length: 24 }, (_, index) => {
        const angle = (index * Math.PI) / 12;
        return point(
          x + Math.cos(angle) * g.bubbleRadius,
          y + Math.sin(angle) * g.bubbleRadius,
        );
      }),
    )}" fill="${filled ? ink : paper}" stroke="${ink}" stroke-width=".8"/>`;
  const marks = [
    ...t.omr_json.centersMm.id.map((b) =>
      bubble(b.x, b.y, code[b.digit] === String(b.value)),
    ),
    ...(shot.missingAnswerPrint ? [] : t.omr_json.centersMm.answers).map((b) =>
      bubble(
        b.x,
        b.y,
        b.question === 1
          ? b.option === 2
          : b.question === 2
            ? false
            : b.question === 3
              ? b.option < 2
              : b.option === 0,
      ),
    ),
  ];
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${paper}"/>${corners.join("")}${marks.join("")}</svg>`,
  );
  let native = sharp(svg).resize(
    Math.round(width * shot.sourceScale),
    Math.round(height * shot.sourceScale),
  );
  if (shot.blur) native = native.blur(shot.blur);
  const nativePixels = await native.png().toBuffer();
  const pixels = await sharp(nativePixels)
    .resize(width, height)
    .png()
    .toBuffer();
  return { pixels, point, g, width, height };
}
async function raster(bytes: Buffer) {
  const { data, info } = await sharp(bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data),
  };
}
function assertCenters(
  t: LockedScanTemplate,
  actual: NonNullable<ReturnType<typeof alignEvidenceBubbles>>,
  expected: Awaited<ReturnType<typeof simulate>>,
  name: string,
  left = 0,
) {
  const localRadius =
    (expected.g.bubbleRadius * expected.width) / expected.g.sheetWidth;
  expect(actual.rings.size, name).toBe(t.omr_json.centersMm.answers.length);
  const worst = Math.max(
    ...t.omr_json.centersMm.answers.map((bubble) => {
      const target = expected.point(bubble.x, bubble.y);
      const ring = actual.rings.get(bubble)!;
      return (
        Math.hypot(ring.x - left - target.x, ring.y - target.y) / localRadius
      );
    }),
  );
  if (process.env.SCANSOB_REPORT_ACCURACY)
    console.info(
      `${name}: ${t.omr_json.centersMm.answers.length} centers, max ${(worst * 100).toFixed(1)}% of printed radius`,
    );
  expect(worst, name).toBeLessThanOrEqual(0.25);
}
function assertReads(t: LockedScanTemplate, image: Raster, code: string) {
  const read = readOpticalMarks(image, t);
  expect(read.studentCode).toBe(code);
  expect(read.answers.slice(0, 3)).toMatchObject([
    { state: "valid", choice: "C" },
    { state: "blank", choice: null },
    { state: "multiple", choice: null },
  ]);
  expect(
    read.answers
      .slice(3)
      .every(({ state, choice }) => state === "valid" && choice === "A"),
  ).toBe(true);
}

for (const [name, full, shot] of [
  [
    "cut half, close and clear",
    false,
    { width: 900, sourceScale: 1, blur: 0, tilt: 0, shift: 0 },
  ],
  [
    "cut half, less source detail, soft and dim",
    false,
    {
      width: 900,
      sourceScale: 0.65,
      blur: 0.65,
      tilt: -0.008,
      shift: 1.3,
      dim: true,
      internalDrift: 3.8,
    },
  ],
  [
    "portrait A4, tilted residual alignment",
    true,
    { width: 900, sourceScale: 0.79, blur: 0.55, tilt: 0.008, shift: -1 },
  ],
] as const) {
  it(name, async () => {
    const t = template(full ? 60 : 40, full);
    const sheet = await simulate(t, "02074", shot);
    const image = await raster(
      await sharp(sheet.pixels).jpeg({ quality: 85 }).toBuffer(),
    );
    const alignment = alignEvidenceBubbles(
      image,
      sheet.g,
      t.omr_json.centersMm.answers,
      0,
    );
    expect(alignment).toBeDefined();
    assertCenters(t, alignment!, sheet, name);
    assertReads(t, image, "02074");
  });
}

it("aligns both leaves independently in an odd-width A4 JPEG", async () => {
  const t = template(40);
  const sheets = await Promise.all([
    simulate(t, "00005", {
      width: 899,
      sourceScale: 0.86,
      blur: 0.5,
      tilt: 0.009,
      shift: 1.4,
    }),
    simulate(t, "02074", {
      width: 900,
      sourceScale: 0.71,
      blur: 0.65,
      tilt: -0.011,
      shift: -0.9,
      dim: true,
    }),
  ]);
  const jpg = await sharp({
    create: {
      width: 1799,
      height: sheets[0].height,
      channels: 3,
      background: "white",
    },
  })
    .composite(
      sheets.map((sheet, index) => ({
        input: sheet.pixels,
        left: index ? 899 : 0,
        top: 0,
      })),
    )
    .jpeg({ quality: 85 })
    .toBuffer();
  const full = await raster(jpg);
  for (const [slot, sheet] of sheets.entries()) {
    const { left, width } = evidenceLeaf(full.width, slot, true);
    const cropped = rasterRegion(full, left, width);
    const alignment = alignEvidenceBubbles(
      cropped,
      sheet.g,
      t.omr_json.centersMm.answers,
      left,
    );
    expect(alignment).toBeDefined();
    assertCenters(t, alignment!, sheet, `A4 slot ${slot + 1}`, left);
    assertReads(t, cropped, slot ? "02074" : "00005");
  }
});

it("withholds rings when corner and printed-outline evidence are inadequate", async () => {
  const t = template(40);
  const sheet = await simulate(t, "02074", {
    width: 900,
    sourceScale: 1,
    blur: 0,
    shift: 0,
    tilt: 0,
    missingCorners: true,
  });
  const missing = await raster(sheet.pixels);
  const small = await raster(
    await sharp(sheet.pixels).resize(380).png().toBuffer(),
  );
  const stretched = await raster(
    await sharp(sheet.pixels)
      .resize(900, 1100, { fit: "fill" })
      .png()
      .toBuffer(),
  );
  for (const bad of [missing, small, stretched]) {
    expect(evidenceAlignment(bad, sheet.g, 0)).toBeUndefined();
    expect(() => readOpticalMarks(bad, t)).toThrow();
  }
  const unprinted = await simulate(t, "02074", {
    width: 900,
    sourceScale: 1,
    blur: 0,
    shift: 0,
    tilt: 0,
    missingAnswerPrint: true,
  });
  const noRings = alignEvidenceBubbles(
    await raster(unprinted.pixels),
    unprinted.g,
    t.omr_json.centersMm.answers,
    0,
  );
  expect(noRings?.rings.size).toBe(0);
});
