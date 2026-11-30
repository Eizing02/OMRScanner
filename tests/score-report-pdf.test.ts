import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Exam } from "@/types/exam";
import type { ReviewItem } from "@/types/result";
import type { ScoreReportDetails } from "@/types/export";

vi.mock("server-only", () => ({}));

import {
  choiceToThai,
  scoreAnswerDetails,
  scoreRow,
} from "@/lib/grading/recalculate";
import { renderScoreReportPdfBuffer } from "@/lib/export/report-pdf";

function sampleExam(questionCount: number, choiceCount: 4 | 5 = 4): Exam {
  const opts = ["A", "B", "C", "D", "E"] as const;
  return {
    id: "20000000-0000-4000-8000-000000000022",
    title: "แบบทดสอบกลางภาค เรื่อง สมการและอสมการเชิงเส้น",
    subject: "คณิตศาสตร์พื้นฐาน",
    classroom: "ม.3/1",
    examType: "กลางภาค",
    year: 2569,
    term: 1,
    questionCount,
    choiceCount,
    passingPercent: 50,
    version: 1,
    stage: 5,
    scanned: 1,
    students: 35,
    reviewCount: 0,
    archived: false,
    updatedAt: "2026-11-30T00:00:00.000Z",
    answerKey: Array.from({ length: questionCount }, (_, i) => ({
      question: i + 1,
      correct: opts[i % choiceCount],
      points: 1,
    })),
  };
}

function sampleReview(exam: Exam, index = 0): ReviewItem {
  const opts = ["A", "B", "C", "D", "E"] as const;
  return {
    id: `30000000-0000-4000-8000-0000000000${String(index + 1).padStart(2, "0")}`,
    examId: exam.id,
    examVersion: 1,
    studentCode: `020${String(10 + index).padStart(2, "0")}`,
    name:
      index % 2 === 0
        ? "เด็กหญิงปิ่นเกล้า ศรีสุวรรณ์"
        : "เด็กชายกิตติกร เหล่าทองสิงห์",
    classroom: "ม.3/1",
    number: index + 1,
    reason: "",
    status: "verified",
    rawAnswers: exam.answerKey.map((k, qi) => {
      if (qi === 2) return { question: k.question, choice: null, state: "blank" };
      if (qi === 5)
        return { question: k.question, choice: null, state: "multiple" };
      if (qi === 7 || qi === 13) {
        const wrong = opts[(opts.indexOf(k.correct) + 1) % exam.choiceCount];
        return { question: k.question, choice: wrong, state: "valid" };
      }
      return { question: k.question, choice: k.correct, state: "valid" };
    }),
    corrections: {},
    resolved: [],
    audit: [],
  };
}

const sampleReport: ScoreReportDetails = {
  school: "โรงเรียนตัวอย่างวิทยาคม",
  title: "แบบทดสอบกลางภาค เรื่อง สมการและอสมการเชิงเส้น",
  subject: "คณิตศาสตร์พื้นฐาน",
  classroom: "ม.3/1",
  term: 1,
  year: 2569,
  passingPercent: 50,
};

function countPdfPages(pdf: Buffer): number {
  const matches = pdf.toString("latin1").match(/\/Type\s*\/Page\b/g);
  return matches?.length ?? 0;
}

describe("PDFKit OpenType Thai score reports", () => {
  const logoBytes = readFileSync(
    resolve(process.cwd(), "public/omr-assets/school-logo.png"),
  );

  it("maps choices A-E to Thai ก-จ", () => {
    expect(["A", "B", "C", "D", "E", null].map(choiceToThai)).toEqual([
      "ก",
      "ข",
      "ค",
      "ง",
      "จ",
      "-",
    ]);
  });

  it("renders a single-page individual 20-question PDF with logo and answer key", async () => {
    const exam = sampleExam(20, 4);
    const review = sampleReview(exam, 0);
    const pdf = await renderScoreReportPdfBuffer({
      rows: [scoreRow(review, exam)],
      report: sampleReport,
      individual: true,
      answerDetails: [scoreAnswerDetails(review, exam)],
      logoBytes,
    });
    expect(pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(pdf.byteLength).toBeGreaterThan(20_000);
    expect(countPdfPages(pdf)).toBe(1);
  });

  it("fits a full 60-question 5-choice individual report cleanly onto 1 A4 page", async () => {
    const exam = sampleExam(60, 5);
    const review = sampleReview(exam, 1);
    const pdf = await renderScoreReportPdfBuffer({
      rows: [scoreRow(review, exam)],
      report: sampleReport,
      individual: true,
      answerDetails: [scoreAnswerDetails(review, exam)],
      logoBytes,
    });
    expect(pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(countPdfPages(pdf)).toBe(1);
  });

  it("renders a multi-page class summary PDF with KPI statistics and pagination", async () => {
    const exam = sampleExam(20, 4);
    const rows = Array.from({ length: 35 }, (_, i) =>
      scoreRow(sampleReview(exam, i), exam),
    );
    const pdf = await renderScoreReportPdfBuffer({
      rows,
      report: sampleReport,
      individual: false,
      logoBytes,
    });
    expect(pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(countPdfPages(pdf)).toBeGreaterThanOrEqual(2);
  });
});
