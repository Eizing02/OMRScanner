import "server-only";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import type {
  ScoreAnswerDetail,
  ScoreExportRow,
  ScoreReportDetails,
} from "@/types/export";
import { choiceToThai } from "@/lib/grading/recalculate";
import { formatExamClassroom } from "@/lib/import/normalize-classroom";
import { scoreReportContext } from "./score-report";

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;

const COLORS = {
  navy: "#10243A",
  cobalt: "#2563EB",
  ink: "#16253B",
  muted: "#4B5D75",
  subtle: "#7B8DA4",
  border: "#D6E0EC",
  divider: "#E4ECF4",
  surface: "#FFFFFF",
  softBg: "#F6F9FC",
  zebra: "#F9FBFD",
  teal: "#087668",
  tealBg: "#E6F6F2",
  tealRow: "#F5FBF9",
  red: "#B52E36",
  redBg: "#FDECEF",
  redRow: "#FFF5F6",
  amber: "#9A5B00",
  amberBg: "#FFF4DC",
  amberRow: "#FFFBF0",
  headerSub: "#D5E2F0",
};

let cachedFonts: { regular: Buffer; bold: Buffer } | null = null;
function loadThaiFonts() {
  if (!cachedFonts) {
    const assets = resolve(process.cwd(), "public", "omr-assets");
    cachedFonts = {
      regular: readFileSync(resolve(assets, "NotoSansThai-Regular.ttf")),
      bold: readFileSync(resolve(assets, "NotoSansThai-Bold.ttf")),
    };
  }
  return cachedFonts;
}

async function normalizeLogoPng(
  rawLogo?: Buffer | null,
): Promise<{ png: Buffer; width: number; height: number } | null> {
  if (!rawLogo || rawLogo.byteLength === 0) return null;
  try {
    const { data, info } = await sharp(rawLogo)
      .rotate()
      .resize({
        width: 240,
        height: 240,
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer({ resolveWithObject: true });
    if (!info.width || !info.height) return null;
    return { png: data, width: info.width, height: info.height };
  } catch {
    return null;
  }
}

function formatScore(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function formatPercent(n: number): string {
  return `${(Math.round(n * 10) / 10).toFixed(1)}%`;
}

function formatThaiDate(date: Date): string {
  return date.toLocaleDateString("th-TH", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Bangkok",
  });
}

function deriveAnswerDetails(
  row: ScoreExportRow,
  provided?: ScoreAnswerDetail[],
): ScoreAnswerDetail[] {
  if (provided?.length) {
    return [...provided].sort((a, b) => a.question - b.question);
  }
  const totalQ = Math.max(0, Number(row["จำนวนข้อ"] ?? 0));
  const out: ScoreAnswerDetail[] = [];
  for (let q = 1; q <= totalQ; q++) {
    const rawAns = String(row[`คำตอบข้อ ${q}`] ?? "").trim();
    const awarded = Number(row[`คะแนนข้อ ${q}`] ?? 0);
    out.push({
      question: q,
      studentChoice: rawAns || null,
      correctChoice: "",
      state: rawAns ? "valid" : "blank",
      awarded,
      maxPoints: Math.max(1, awarded),
    });
  }
  return out;
}

function drawCheckmark(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  color: string,
) {
  doc
    .save()
    .strokeColor(color)
    .lineWidth(1.5)
    .lineCap("round")
    .lineJoin("round")
    .moveTo(cx - 3.6, cy + 0.2)
    .lineTo(cx - 1.0, cy + 3.0)
    .lineTo(cx + 4.0, cy - 2.8)
    .stroke()
    .restore();
}

function drawCross(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  color: string,
) {
  doc
    .save()
    .strokeColor(color)
    .lineWidth(1.4)
    .lineCap("round")
    .moveTo(cx - 3.0, cy - 3.0)
    .lineTo(cx + 3.0, cy + 3.0)
    .moveTo(cx + 3.0, cy - 3.0)
    .lineTo(cx - 3.0, cy + 3.0)
    .stroke()
    .restore();
}

function drawDash(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  color: string,
) {
  doc
    .save()
    .strokeColor(color)
    .lineWidth(1.4)
    .lineCap("round")
    .moveTo(cx - 3.5, cy)
    .lineTo(cx + 3.5, cy)
    .stroke()
    .restore();
}

function drawPill(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  text: string,
  bg: string,
  fg: string,
  fontSize = 8.5,
) {
  doc.save().roundedRect(x, y, w, h, h / 2).fill(bg).restore();
  doc
    .font("ThaiBold")
    .fontSize(fontSize)
    .fillColor(fg)
    .text(text, x, y + (h - fontSize * 1.35) / 2, {
      width: w,
      align: "center",
      lineBreak: false,
    });
}

const thaiGraphemes = new Intl.Segmenter("th", { granularity: "grapheme" });

function fitSingleLine(
  doc: PDFKit.PDFDocument,
  text: string,
  maxWidth: number,
): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (doc.widthOfString(clean) <= maxWidth) return clean;
  const chars = Array.from(thaiGraphemes.segment(clean), (s) => s.segment);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(`${chars.slice(0, mid).join("")}…`) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${chars.slice(0, Math.max(1, lo)).join("").trimEnd()}…`;
}

function drawHeaderBanner(
  doc: PDFKit.PDFDocument,
  report: ScoreReportDetails,
  docTitle: string,
  dateLabel: string,
  logo: { png: Buffer; width: number; height: number } | null,
  compact = false,
) {
  const top = 28;
  const height = compact ? 56 : 86;

  doc.save().roundedRect(MARGIN, top, CONTENT_W, height, 8).fill(COLORS.navy).restore();
  // Bottom cobalt accent line inside banner
  doc
    .save()
    .rect(MARGIN, top + height - 3, CONTENT_W, 3)
    .fill(COLORS.cobalt)
    .restore();

  let textX = MARGIN + 16;
  if (logo && !compact) {
    const boxSize = 54;
    const bx = MARGIN + 14;
    const by = top + (height - 3 - boxSize) / 2;
    doc.save().roundedRect(bx, by, boxSize, boxSize, 7).fill("#FFFFFF").restore();
    const pad = 4;
    const maxDim = boxSize - pad * 2;
    const scale = Math.min(maxDim / logo.width, maxDim / logo.height);
    const drawW = logo.width * scale;
    const drawH = logo.height * scale;
    doc.image(logo.png, bx + (boxSize - drawW) / 2, by + (boxSize - drawH) / 2, {
      width: drawW,
      height: drawH,
    });
    textX = bx + boxSize + 14;
  }

  const dateBoxW = 98;
  const titleMaxW = MARGIN + CONTENT_W - textX - dateBoxW - 16;

  if (compact) {
    doc.font("ThaiBold").fontSize(11.5).fillColor("#FFFFFF");
    doc.text(
      fitSingleLine(doc, `${docTitle} · ${report.title}`, titleMaxW),
      textX,
      top + 10,
      { lineBreak: false },
    );
    doc.font("Thai").fontSize(8.8).fillColor(COLORS.headerSub);
    doc.text(
      fitSingleLine(
        doc,
        `${report.school} · ${scoreReportContext(report)}`,
        titleMaxW,
      ),
      textX,
      top + 30,
      { lineBreak: false },
    );
  } else {
    doc.font("Thai").fontSize(9.2).fillColor(COLORS.headerSub);
    doc.text(fitSingleLine(doc, report.school, titleMaxW), textX, top + 9, {
      lineBreak: false,
    });
    doc.font("ThaiBold").fontSize(15).fillColor("#FFFFFF");
    doc.text(fitSingleLine(doc, docTitle, titleMaxW), textX, top + 23, {
      lineBreak: false,
    });
    doc.font("ThaiBold").fontSize(9.5).fillColor("#EBF2FA");
    doc.text(fitSingleLine(doc, report.title, titleMaxW), textX, top + 47, {
      lineBreak: false,
    });
    doc.font("Thai").fontSize(8.6).fillColor("#BFD2E6");
    doc.text(
      fitSingleLine(doc, scoreReportContext(report), titleMaxW),
      textX,
      top + 63,
      { lineBreak: false },
    );
  }

  // Date pill on top right
  const pillX = MARGIN + CONTENT_W - dateBoxW - 12;
  const pillY = compact ? top + 16 : top + 16;
  doc
    .save()
    .roundedRect(pillX, pillY, dateBoxW, 22, 11)
    .fill("#1D3856")
    .restore();
  doc
    .font("Thai")
    .fontSize(8.5)
    .fillColor("#E5EFF9")
    .text(dateLabel, pillX, pillY + 4.5, {
      width: dateBoxW,
      align: "center",
      lineBreak: false,
    });

  return top + height;
}

function drawSignatureAndFooters(
  doc: PDFKit.PDFDocument,
  dateLabel: string,
  signatureY: number,
) {
  const sigY = Math.min(signatureY, PAGE_H - 64);
  doc
    .save()
    .strokeColor(COLORS.divider)
    .lineWidth(0.7)
    .moveTo(MARGIN, sigY)
    .lineTo(MARGIN + CONTENT_W, sigY)
    .stroke()
    .restore();

  doc
    .font("Thai")
    .fontSize(9)
    .fillColor(COLORS.muted)
    .text(
      "ลงชื่อ .................................................................. ครูผู้สอน",
      MARGIN,
      sigY + 12,
      { width: 280, lineBreak: false },
    );
  doc
    .font("Thai")
    .fontSize(8.5)
    .fillColor(COLORS.subtle)
    .text(
      `ออกรายงานเมื่อ ${dateLabel} · ระบบตรวจข้อสอบ ScanSob`,
      MARGIN + 280,
      sigY + 12,
      { width: CONTENT_W - 280, align: "right", lineBreak: false },
    );

  // Stamp page numbers across all buffered pages
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc
      .font("Thai")
      .fontSize(8.5)
      .fillColor(COLORS.subtle)
      .text(`หน้า ${i + 1} / ${range.count}`, MARGIN, PAGE_H - 28, {
        width: CONTENT_W,
        align: "right",
        lineBreak: false,
      });
  }
}

function renderIndividualReport(
  doc: PDFKit.PDFDocument,
  row: ScoreExportRow,
  report: ScoreReportDetails,
  dateLabel: string,
  logo: { png: Buffer; width: number; height: number } | null,
  providedDetails?: ScoreAnswerDetail[],
) {
  const afterHeader = drawHeaderBanner(
    doc,
    report,
    "รายงานผลสอบรายบุคคล",
    dateLabel,
    logo,
  );

  // Student & Score Hero Card
  const cardY = afterHeader + 12;
  const cardH = 88;
  doc
    .save()
    .roundedRect(MARGIN, cardY, CONTENT_W, cardH, 8)
    .fillAndStroke(COLORS.softBg, COLORS.border)
    .restore();

  const studentName = String(row["ชื่อ-สกุล"] ?? "-");
  const studentCode = String(row["รหัสนักเรียน"] ?? "-");
  const classroom = String(row["ชั้น/ห้อง"] ?? report.classroom ?? "-");
  const seatNo = String(row["เลขที่"] ?? "").trim();
  const score = Number(row["คะแนนที่ได้"] ?? 0);
  const maxScore = Number(row["คะแนนเต็ม"] ?? 0);
  const percent =
    row["เปอร์เซ็นต์"] !== undefined
      ? Number(row["เปอร์เซ็นต์"])
      : maxScore > 0
        ? (score / maxScore) * 100
        : 0;
  const passed = String(row["ผ่าน/ไม่ผ่าน"] ?? "") === "ผ่าน";

  const details = deriveAnswerDetails(row, providedDetails);
  const correctCount =
    row["ถูก"] !== undefined
      ? Number(row["ถูก"])
      : details.filter((d) => d.awarded > 0).length;
  const blankCount =
    row["ไม่ตอบ"] !== undefined
      ? Number(row["ไม่ตอบ"])
      : details.filter((d) => d.state === "blank").length;
  const multiCount =
    row["ฝนหลายคำตอบ"] !== undefined
      ? Number(row["ฝนหลายคำตอบ"])
      : details.filter((d) => d.state === "multiple").length;
  const wrongCount =
    row["ผิด"] !== undefined
      ? Number(row["ผิด"])
      : Math.max(0, details.length - correctCount - blankCount - multiCount);

  // Left half: Student identity + breakdown pills
  const leftX = MARGIN + 16;
  const leftW = 318;
  doc
    .font("ThaiBold")
    .fontSize(13.5)
    .fillColor(COLORS.ink)
    .text(studentName, leftX, cardY + 12, {
      width: leftW,
      ellipsis: true,
      lineBreak: false,
    });

  const metaParts = [`รหัสประจำตัว ${studentCode}`, `ชั้น ${classroom}`];
  if (seatNo) metaParts.push(`เลขที่ ${seatNo}`);
  doc
    .font("Thai")
    .fontSize(9.5)
    .fillColor(COLORS.muted)
    .text(metaParts.join("   ·   "), leftX, cardY + 35, {
      width: leftW,
      ellipsis: true,
      lineBreak: false,
    });

  let pillX = leftX;
  const pillY = cardY + 58;
  drawPill(doc, pillX, pillY, 64, 19, `ถูก ${correctCount}`, COLORS.tealBg, COLORS.teal, 8.5);
  pillX += 70;
  drawPill(doc, pillX, pillY, 64, 19, `ผิด ${wrongCount}`, COLORS.redBg, COLORS.red, 8.5);
  pillX += 70;
  drawPill(doc, pillX, pillY, 72, 19, `ไม่ตอบ ${blankCount}`, COLORS.amberBg, COLORS.amber, 8.5);
  if (multiCount > 0) {
    pillX += 78;
    drawPill(doc, pillX, pillY, 72, 19, `ฝนซ้ำ ${multiCount}`, COLORS.amberBg, COLORS.amber, 8.5);
  }

  // Vertical divider inside hero card
  const divX = MARGIN + 348;
  doc
    .save()
    .strokeColor(COLORS.border)
    .lineWidth(0.8)
    .moveTo(divX, cardY + 12)
    .lineTo(divX, cardY + cardH - 12)
    .stroke()
    .restore();

  // Right half: Prominent score, percentage, pass badge, progress bar
  const rightX = divX + 16;
  const rightW = MARGIN + CONTENT_W - rightX - 14;
  doc
    .font("ThaiBold")
    .fontSize(19)
    .fillColor(COLORS.navy)
    .text(`${formatScore(score)} / ${formatScore(maxScore)}`, rightX, cardY + 10, {
      width: rightW - 44,
      lineBreak: false,
    });
  doc
    .font("Thai")
    .fontSize(9.5)
    .fillColor(COLORS.muted)
    .text("คะแนน", rightX + rightW - 42, cardY + 19, {
      width: 42,
      align: "right",
      lineBreak: false,
    });

  doc
    .font("ThaiBold")
    .fontSize(11)
    .fillColor(passed ? COLORS.teal : COLORS.red)
    .text(formatPercent(percent), rightX, cardY + 41, {
      width: 60,
      lineBreak: false,
    });

  drawPill(
    doc,
    rightX + rightW - 76,
    cardY + 39,
    76,
    19,
    passed ? "ผ่านเกณฑ์" : "ไม่ผ่านเกณฑ์",
    passed ? COLORS.tealBg : COLORS.redBg,
    passed ? COLORS.teal : COLORS.red,
    8.5,
  );

  // Progress bar
  const barY = cardY + 68;
  const clampedPct = Math.max(0, Math.min(100, percent));
  doc
    .save()
    .roundedRect(rightX, barY, rightW, 6, 3)
    .fill("#E2E9F2")
    .restore();
  if (clampedPct > 0) {
    doc
      .save()
      .roundedRect(rightX, barY, Math.max(6, (rightW * clampedPct) / 100), 6, 3)
      .fill(passed ? COLORS.teal : COLORS.red)
      .restore();
  }

  // Section Heading + Legend
  const secY = cardY + cardH + 14;
  doc
    .font("ThaiBold")
    .fontSize(11)
    .fillColor(COLORS.navy)
    .text("รายละเอียดคำตอบรายข้อ (เปรียบเทียบเฉลย)", MARGIN, secY, {
      width: 280,
      lineBreak: false,
    });

  // Compact inline legend on the right
  const legY = secY + 2;
  const legendItems = [
    { label: "ถูก", bg: COLORS.tealBg, fg: COLORS.teal, w: 36 },
    { label: "ผิด", bg: COLORS.redBg, fg: COLORS.red, w: 36 },
    { label: "ไม่ตอบ/ซ้ำ", bg: COLORS.amberBg, fg: COLORS.amber, w: 62 },
  ];
  let legX = MARGIN + CONTENT_W - legendItems.reduce((s, i) => s + i.w + 6, -6);
  for (const item of legendItems) {
    drawPill(doc, legX, legY, item.w, 15, item.label, item.bg, item.fg, 7.8);
    legX += item.w + 6;
  }

  // Multi-column ordered question table (fits up to 60 questions cleanly on 1 page)
  const tableTop = secY + 22;
  const totalQ = details.length;
  const colCount = totalQ > 36 ? 3 : totalQ > 12 ? 2 : 1;
  const rowsPerCol = Math.ceil(totalQ / colCount);
  const colGap = colCount === 3 ? 10 : colCount === 2 ? 14 : 0;
  const colW = (CONTENT_W - colGap * (colCount - 1)) / colCount;
  const headerH = 22;
  const rowH = colCount === 3 ? 21 : rowsPerCol > 14 ? 21.5 : 24;

  // Sub-column ratios: ข้อ | ตอบ | เฉลย | ผล | คะแนน
  const ratios =
    colCount === 3
      ? [0.17, 0.23, 0.2, 0.18, 0.22]
      : [0.15, 0.24, 0.2, 0.19, 0.22];
  const subW = ratios.map((r) => colW * r);
  const headers = ["ข้อ", "ตอบ", "เฉลย", "ผล", "คะแนน"];

  for (let col = 0; col < colCount; col++) {
    const startIdx = col * rowsPerCol;
    const slice = details.slice(startIdx, startIdx + rowsPerCol);
    if (!slice.length) continue;

    const cx = MARGIN + col * (colW + colGap);
    const blockH = headerH + slice.length * rowH;

    // Outer subtle rounded border around each column block
    doc
      .save()
      .roundedRect(cx, tableTop, colW, blockH, 5)
      .fill(COLORS.surface)
      .restore();

    // Navy column header
    doc
      .save()
      .roundedRect(cx, tableTop, colW, headerH, 5)
      .fill(COLORS.navy)
      .rect(cx, tableTop + headerH - 5, colW, 5)
      .fill(COLORS.navy)
      .restore();

    let hx = cx;
    doc.font("ThaiBold").fontSize(8.5).fillColor("#FFFFFF");
    for (let s = 0; s < headers.length; s++) {
      doc.text(headers[s], hx + 2, tableTop + 5, {
        width: subW[s] - 4,
        align: s === 4 ? "right" : "center",
        lineBreak: false,
      });
      hx += subW[s];
    }

    // Question rows
    for (let r = 0; r < slice.length; r++) {
      const item = slice[r];
      const ry = tableTop + headerH + r * rowH;
      const isCorrect =
        item.state === "valid" &&
        (item.correctChoice
          ? item.studentChoice === item.correctChoice
          : item.awarded > 0);
      const isBlankOrMulti =
        item.state === "blank" ||
        item.state === "multiple" ||
        !item.studentChoice;

      const rowFill = isCorrect
        ? r % 2 === 1
          ? COLORS.zebra
          : COLORS.surface
        : isBlankOrMulti
          ? COLORS.amberRow
          : COLORS.redRow;

      doc.save().rect(cx, ry, colW, rowH).fill(rowFill).restore();

      // Horizontal separator
      if (r < slice.length - 1) {
        doc
          .save()
          .strokeColor(COLORS.divider)
          .lineWidth(0.5)
          .moveTo(cx, ry + rowH)
          .lineTo(cx + colW, ry + rowH)
          .stroke()
          .restore();
      }

      const textY = ry + (rowH - 11.5) / 2;
      let sx = cx;

      // 1. Question number
      doc
        .font("ThaiBold")
        .fontSize(8.8)
        .fillColor(COLORS.muted)
        .text(String(item.question), sx + 2, textY, {
          width: subW[0] - 4,
          align: "center",
          lineBreak: false,
        });
      sx += subW[0];

      // 2. Student answer (Thai choice ก-จ)
      const studentText =
        item.state === "multiple"
          ? "ฝนซ้ำ"
          : item.state === "blank" || !item.studentChoice
            ? "-"
            : choiceToThai(item.studentChoice);
      doc
        .font("ThaiBold")
        .fontSize(9.2)
        .fillColor(
          isCorrect
            ? COLORS.teal
            : isBlankOrMulti
              ? COLORS.amber
              : COLORS.red,
        )
        .text(studentText, sx + 2, textY - 0.3, {
          width: subW[1] - 4,
          align: "center",
          lineBreak: false,
        });
      sx += subW[1];

      // 3. Correct answer key (Thai choice ก-จ)
      const keyText = item.correctChoice ? choiceToThai(item.correctChoice) : "-";
      doc
        .font("ThaiBold")
        .fontSize(9.2)
        .fillColor(COLORS.ink)
        .text(keyText, sx + 2, textY - 0.3, {
          width: subW[2] - 4,
          align: "center",
          lineBreak: false,
        });
      sx += subW[2];

      // 4. Status vector icon (✓ / ✗ / -)
      const iconCx = sx + subW[3] / 2;
      const iconCy = ry + rowH / 2;
      if (isCorrect) {
        drawCheckmark(doc, iconCx, iconCy, COLORS.teal);
      } else if (isBlankOrMulti) {
        drawDash(doc, iconCx, iconCy, COLORS.amber);
      } else {
        drawCross(doc, iconCx, iconCy, COLORS.red);
      }
      sx += subW[3];

      // 5. Points awarded
      doc
        .font(item.awarded > 0 ? "ThaiBold" : "Thai")
        .fontSize(8.8)
        .fillColor(item.awarded > 0 ? COLORS.ink : COLORS.subtle)
        .text(formatScore(item.awarded), sx + 2, textY, {
          width: subW[4] - 6,
          align: "right",
          lineBreak: false,
        });
    }

    // Crisp outer frame
    doc
      .save()
      .roundedRect(cx, tableTop, colW, blockH, 5)
      .strokeColor(COLORS.border)
      .lineWidth(0.75)
      .stroke()
      .restore();
  }

  const maxBlockBottom = tableTop + headerH + rowsPerCol * rowH;
  drawSignatureAndFooters(doc, dateLabel, Math.max(maxBlockBottom + 24, PAGE_H - 72));
}

function renderClassReport(
  doc: PDFKit.PDFDocument,
  rows: ScoreExportRow[],
  report: ScoreReportDetails,
  dateLabel: string,
  logo: { png: Buffer; width: number; height: number } | null,
) {
  const afterHeader = drawHeaderBanner(
    doc,
    report,
    "รายงานผลสอบประจำชุดสอบ",
    dateLabel,
    logo,
  );

  // Class Summary Statistics Strip (4 KPI Cards)
  const count = rows.length;
  const scores = rows.map((r) => Number(r["คะแนนที่ได้"] ?? 0));
  const maxPossible = Number(rows[0]?.["คะแนนเต็ม"] ?? 0);
  const avg = count ? scores.reduce((a, b) => a + b, 0) / count : 0;
  const avgPct = maxPossible > 0 ? (avg / maxPossible) * 100 : 0;
  const high = count ? Math.max(...scores) : 0;
  const low = count ? Math.min(...scores) : 0;
  const passedCount = rows.filter(
    (r) => String(r["ผ่าน/ไม่ผ่าน"] ?? "") === "ผ่าน",
  ).length;
  const passPct = count ? (passedCount / count) * 100 : 0;

  const kpiY = afterHeader + 12;
  const kpiH = 54;
  const kpiGap = 10;
  const kpiW = (CONTENT_W - kpiGap * 3) / 4;
  const kpis = [
    {
      label: "ผู้เข้าสอบ (ยืนยันแล้ว)",
      value: `${count} คน`,
      sub: report.classroom ? formatExamClassroom(report.classroom) : "ทุกห้อง",
      accent: COLORS.navy,
    },
    {
      label: "คะแนนเฉลี่ย",
      value: `${formatScore(Math.round(avg * 10) / 10)} / ${formatScore(maxPossible)}`,
      sub: formatPercent(avgPct),
      accent: COLORS.cobalt,
    },
    {
      label: "สูงสุด / ต่ำสุด",
      value: `${formatScore(high)} / ${formatScore(low)}`,
      sub: `เต็ม ${formatScore(maxPossible)} คะแนน`,
      accent: COLORS.ink,
    },
    {
      label: "ผ่านเกณฑ์",
      value: `${passedCount} คน`,
      sub: `${formatPercent(passPct)} · ไม่ผ่าน ${count - passedCount}`,
      accent: COLORS.teal,
    },
  ];

  for (let i = 0; i < kpis.length; i++) {
    const x = MARGIN + i * (kpiW + kpiGap);
    const kpi = kpis[i];
    doc
      .save()
      .roundedRect(x, kpiY, kpiW, kpiH, 7)
      .fillAndStroke(COLORS.softBg, COLORS.border)
      .restore();
    doc
      .font("Thai")
      .fontSize(8.2)
      .fillColor(COLORS.muted)
      .text(kpi.label, x + 10, kpiY + 7, { width: kpiW - 20, lineBreak: false });
    doc
      .font("ThaiBold")
      .fontSize(13)
      .fillColor(kpi.accent)
      .text(kpi.value, x + 10, kpiY + 20, { width: kpiW - 20, lineBreak: false });
    doc
      .font("Thai")
      .fontSize(8)
      .fillColor(COLORS.subtle)
      .text(kpi.sub, x + 10, kpiY + 38, {
        width: kpiW - 20,
        ellipsis: true,
        lineBreak: false,
      });
  }

  // Class Score Table
  const cols = [
    { title: "เลขที่", w: 36, align: "center" as const },
    { title: "รหัส", w: 62, align: "center" as const },
    { title: "ชื่อ-สกุล", w: 165.28, align: "left" as const },
    { title: "ชั้น", w: 54, align: "center" as const },
    { title: "ถูก / ผิด / ว่าง", w: 68, align: "center" as const },
    { title: "คะแนน", w: 56, align: "right" as const },
    { title: "ร้อยละ", w: 42, align: "right" as const },
    { title: "ผล", w: 40, align: "center" as const },
  ];

  const headerH = 24;
  let y = kpiY + kpiH + 14;

  const drawTableHeader = (topY: number) => {
    doc
      .save()
      .roundedRect(MARGIN, topY, CONTENT_W, headerH, 5)
      .fill(COLORS.navy)
      .rect(MARGIN, topY + headerH - 5, CONTENT_W, 5)
      .fill(COLORS.navy)
      .restore();
    let x = MARGIN;
    doc.font("ThaiBold").fontSize(8.8).fillColor("#FFFFFF");
    for (const col of cols) {
      doc.text(col.title, x + 4, topY + 6, {
        width: col.w - 8,
        align: col.align,
        lineBreak: false,
      });
      x += col.w;
    }
    return topY + headerH;
  };

  y = drawTableHeader(y);
  const pageBottom = PAGE_H - 76;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = String(row["ชื่อ-สกุล"] ?? "-");
    doc.font("Thai").fontSize(9.2);
    const nameH = doc.heightOfString(name, { width: cols[2].w - 8 });
    const rowH = Math.max(22, Math.ceil(nameH) + 10);

    if (y + rowH > pageBottom) {
      doc.addPage();
      const afterCompact = drawHeaderBanner(
        doc,
        report,
        "รายงานผลสอบประจำชุดสอบ",
        dateLabel,
        logo,
        true,
      );
      y = drawTableHeader(afterCompact + 12);
    }

    doc
      .save()
      .rect(MARGIN, y, CONTENT_W, rowH)
      .fill(i % 2 === 1 ? COLORS.zebra : COLORS.surface)
      .restore();

    doc
      .save()
      .strokeColor(COLORS.divider)
      .lineWidth(0.5)
      .moveTo(MARGIN, y + rowH)
      .lineTo(MARGIN + CONTENT_W, y + rowH)
      .stroke()
      .restore();

    const sScore = Number(row["คะแนนที่ได้"] ?? 0);
    const sMax = Number(row["คะแนนเต็ม"] ?? 0);
    const sPct =
      row["เปอร์เซ็นต์"] !== undefined
        ? Number(row["เปอร์เซ็นต์"])
        : sMax > 0
          ? (sScore / sMax) * 100
          : 0;
    const isPass = String(row["ผ่าน/ไม่ผ่าน"] ?? "") === "ผ่าน";
    const cRight = Number(row["ถูก"] ?? 0);
    const cWrong = Number(row["ผิด"] ?? 0);
    const cBlank = Number(row["ไม่ตอบ"] ?? 0);

    const textY = y + (rowH - 12.5) / 2;
    let x = MARGIN;

    // 1. Seat no
    doc
      .font("Thai")
      .fontSize(9)
      .fillColor(COLORS.muted)
      .text(String(row["เลขที่"] ?? "-"), x + 4, textY, {
        width: cols[0].w - 8,
        align: "center",
        lineBreak: false,
      });
    x += cols[0].w;

    // 2. Student code
    doc
      .font("ThaiBold")
      .fontSize(9)
      .fillColor(COLORS.ink)
      .text(String(row["รหัสนักเรียน"] ?? "-"), x + 4, textY, {
        width: cols[1].w - 8,
        align: "center",
        lineBreak: false,
      });
    x += cols[1].w;

    // 3. Name (allows wrapping cleanly without clipping)
    doc
      .font("Thai")
      .fontSize(9.2)
      .fillColor(COLORS.ink)
      .text(name, x + 4, y + (rowH - nameH) / 2, {
        width: cols[2].w - 8,
        align: "left",
      });
    x += cols[2].w;

    // 4. Classroom
    doc
      .font("Thai")
      .fontSize(9)
      .fillColor(COLORS.muted)
      .text(String(row["ชั้น/ห้อง"] ?? "-"), x + 4, textY, {
        width: cols[3].w - 8,
        align: "center",
        lineBreak: false,
      });
    x += cols[3].w;

    // 5. Breakdown
    doc
      .font("Thai")
      .fontSize(8.8)
      .fillColor(COLORS.muted)
      .text(`${cRight} / ${cWrong} / ${cBlank}`, x + 4, textY, {
        width: cols[4].w - 8,
        align: "center",
        lineBreak: false,
      });
    x += cols[4].w;

    // 6. Score
    doc
      .font("ThaiBold")
      .fontSize(9.2)
      .fillColor(COLORS.navy)
      .text(`${formatScore(sScore)} / ${formatScore(sMax)}`, x + 4, textY, {
        width: cols[5].w - 8,
        align: "right",
        lineBreak: false,
      });
    x += cols[5].w;

    // 7. Percent
    doc
      .font("Thai")
      .fontSize(8.8)
      .fillColor(COLORS.muted)
      .text(formatPercent(sPct), x + 4, textY, {
        width: cols[6].w - 8,
        align: "right",
        lineBreak: false,
      });
    x += cols[6].w;

    // 8. Pass/Fail pill
    drawPill(
      doc,
      x + 3,
      y + (rowH - 16) / 2,
      cols[7].w - 6,
      16,
      isPass ? "ผ่าน" : "ไม่ผ่าน",
      isPass ? COLORS.tealBg : COLORS.redBg,
      isPass ? COLORS.teal : COLORS.red,
      7.8,
    );
    y += rowH;
  }

  // Final summary footer row if fits, else next page
  if (y + 24 > pageBottom) {
    doc.addPage();
    y = drawHeaderBanner(doc, report, "รายงานผลสอบประจำชุดสอบ", dateLabel, logo, true) + 16;
  }
  doc
    .save()
    .rect(MARGIN, y, CONTENT_W, 24)
    .fill(COLORS.softBg)
    .strokeColor(COLORS.border)
    .lineWidth(0.75)
    .rect(MARGIN, y, CONTENT_W, 24)
    .stroke()
    .restore();
  doc
    .font("ThaiBold")
    .fontSize(9)
    .fillColor(COLORS.navy)
    .text(
      `สรุปภาพรวม: เข้าสอบ ${count} คน · คะแนนเฉลี่ย ${formatScore(Math.round(avg * 10) / 10)} / ${formatScore(maxPossible)} (${formatPercent(avgPct)}) · ผ่าน ${passedCount} คน (${formatPercent(passPct)})`,
      MARGIN + 10,
      y + 6,
      { width: CONTENT_W - 20, lineBreak: false },
    );

  drawSignatureAndFooters(doc, dateLabel, y + 38);
}

/**
 * Renders a crisp vector A4 PDF score report using PDFKit + fontkit for genuine
 * Thai OpenType GSUB/GPOS vowel & tone-mark shaping.
 */
export async function renderScoreReportPdfBuffer(input: {
  rows: ScoreExportRow[];
  report: ScoreReportDetails;
  individual?: boolean;
  answerDetails?: ScoreAnswerDetail[][];
  logoBytes?: Buffer | null;
}): Promise<Buffer> {
  if (!input.rows.length) {
    throw new Error("ไม่พบคะแนนสำหรับสร้างรายงาน");
  }
  const fonts = loadThaiFonts();
  const logo = await normalizeLogoPng(input.logoBytes);
  const dateLabel = formatThaiDate(new Date());

  return new Promise<Buffer>((resolvePdf, rejectPdf) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 0,
      bufferPages: true,
      info: {
        Title: input.individual
          ? `รายงานผลสอบรายบุคคล - ${input.report.title}`
          : `รายงานผลสอบ - ${input.report.title}`,
        Author: input.report.school,
        Creator: "ScanSob",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolvePdf(Buffer.concat(chunks)));
    doc.on("error", rejectPdf);

    doc.registerFont("Thai", fonts.regular);
    doc.registerFont("ThaiBold", fonts.bold);

    if (input.individual) {
      renderIndividualReport(
        doc,
        input.rows[0],
        input.report,
        dateLabel,
        logo,
        input.answerDetails?.[0],
      );
    } else {
      renderClassReport(doc, input.rows, input.report, dateLabel, logo);
    }

    doc.end();
  });
}
