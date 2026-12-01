import { afterAll, beforeAll, expect, it } from "vitest";
import type { ExamReviewProgress, WorkspaceSummary } from "@/types/roster";
import { owner, teacherA, teacherB } from "./score-integration-fixture";
import {
  examReviewFixture,
  seedReviewProgressClass,
} from "./student-roster-fixture";

let f: Awaited<ReturnType<typeof examReviewFixture>>;
let exam: Awaited<ReturnType<typeof seedReviewProgressClass>>;

beforeAll(async () => {
  f = await examReviewFixture();
  exam = await seedReviewProgressClass(f);
}, 60000);
afterAll(async () => {
  await f?.db.close();
});

const read = <T>(view: string, args = {}, actor = teacherA) =>
  f.rpc<T>(actor, "get_workspace_read_model", {
    school_id: f.schoolA,
    view,
    ...args,
  });

it("shows the one missing student at 26/27 with zero pending, and pages and searches confirmed rows", async () => {
  const examId = exam.examId;
  const counts = { confirmed: 26, pending: 0, missing: 1, unidentified: 0 };
  const progress = await read<ExamReviewProgress>("exam_progress", { examId });
  expect(progress).toMatchObject({
    examVersion: 1,
    rosterSource: "frozen",
    counts,
    total: 1,
    items: [
      {
        studentCode: "00124",
        status: "missing",
        hasRejected: false,
        scanId: null,
      },
    ],
  });
  const summary = await read<WorkspaceSummary>("summary");
  expect(summary.exams.find((row) => row.id === examId)).toMatchObject({
    students: 27,
    scanned: 26,
    reviewCount: 0,
    reviewProgress: counts,
  });
  const confirmedPage = await read<ExamReviewProgress>("exam_progress", {
    examId,
    status: "verified",
    limit: 25,
    page: 1,
  });
  expect(confirmedPage).toMatchObject({
    total: 26,
    counts,
    items: [{ studentCode: "00123", status: "verified", scanId: exam.scanId }],
  });
  const search = await read<ExamReviewProgress>("exam_progress", {
    examId,
    status: "all",
    query: " 00124 ",
  });
  expect(search.items.map((row) => row.studentCode)).toEqual(["00124"]);
  expect(search.counts).toEqual(counts);
});

it("separates pending students, rejected scans, and papers whose student is unresolved", async () => {
  const { examId, scanId: unidentified } = await f.exam(0);
  const { scanId } = await f.exam(1, examId);
  await f.db.query(
    "update scan_records set student_id=null,sheet_id=null,raw_student_code=null where id=$1",
    [unidentified],
  );
  await f.db.query("update exam_results set student_id=null where scan_id=$1", [
    unidentified,
  ]);

  const lookup = () =>
    read<ExamReviewProgress>("exam_progress", { examId, query: "00124" });
  expect(await lookup()).toMatchObject({
    unidentifiedScanId: unidentified,
    counts: { confirmed: 0, pending: 1, missing: 26, unidentified: 1 },
    items: [
      {
        studentCode: "00124",
        status: "needs_review",
        scanId,
        hasRejected: false,
      },
    ],
  });
  await f.rpc(teacherA, "review_scan", {
    school_id: f.schoolA,
    scanId,
    revision: 1,
    action: "reject",
    reason: "ภาพจำลองไม่ชัด",
  });
  expect(await lookup()).toMatchObject({
    counts: { confirmed: 0, pending: 0, missing: 27, unidentified: 1 },
    items: [
      {
        studentCode: "00124",
        status: "missing",
        scanId: null,
        hasRejected: true,
      },
    ],
  });
  const replacement = await f.exam(1, examId);
  await f.confirm(replacement.scanId);
  const verified = await read<ExamReviewProgress>("exam_progress", {
    examId,
    status: "verified",
  });
  expect(verified.items).toMatchObject([
    {
      studentCode: "00124",
      status: "verified",
      scanId: replacement.scanId,
      hasRejected: false,
    },
  ]);
});

it("uses a printed roster after roster changes and an unprinted revision, with exam and workspace isolation", async () => {
  const examId = exam.examId;
  await f.db.query(
    "update students set classroom_name='ม.2/1' where school_id=$1 and student_code='00124'",
    [f.schoolA],
  );
  await f.rpc(teacherA, "create_exam_version", {
    ...exam.config,
    title: "เวอร์ชันร่างใหม่",
    school_id: f.schoolA,
    exam_id: examId,
    expected_version: 1,
  });
  expect(
    await read<ExamReviewProgress>("exam_progress", { examId }, owner),
  ).toMatchObject({
    examVersion: 1,
    rosterSource: "frozen",
    items: [{ studentCode: "00124" }],
  });
  const draft = await f.rpc<{ id: string }>(teacherA, "create_exam_draft", {
    ...exam.config,
    title: "ยังไม่เคยพิมพ์",
    school_id: f.schoolA,
  });
  expect(
    await read<ExamReviewProgress>("exam_progress", { examId: draft.id }),
  ).toMatchObject({
    rosterSource: "current",
    counts: { confirmed: 0, pending: 0, missing: 26 },
  });
  await expect(read("exam_progress", { examId }, teacherB)).rejects.toThrow(
    "FORBIDDEN",
  );
  await expect(
    read("exam_progress", { school_id: f.schoolB, examId }, teacherB),
  ).rejects.toThrow("EXAM_NOT_FOUND");
  await expect(
    read("detail", { examId: draft.id, id: exam.scanId }),
  ).rejects.toThrow("SCAN_NOT_FOUND");
  await expect(
    read("detail", { examId, id: exam.scanId }),
  ).resolves.toMatchObject({ review: { id: exam.scanId, examId } });
});
