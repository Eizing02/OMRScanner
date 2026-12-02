import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildExamClassroomOptions,
  formatExamClassroom,
  matchesExamClassroom,
} from "@/lib/import/normalize-classroom";
import {
  defaultLayout,
  printStudentErrors,
  type SheetLayout,
} from "@/lib/omr/generate-template";
import { createSetIdentity } from "@/lib/omr/qr";
import { scoreReportContext } from "@/lib/export/score-report";
import { scoreEventSchema } from "@/lib/integrations/mathquest/contract";
import type { ExamReviewProgress, WorkspaceSummary } from "@/types/roster";
import { teacherA } from "./score-integration-fixture";
import { examReviewFixture } from "./student-roster-fixture";

describe("grade-level classroom options and helpers", () => {
  it("adds (ทุกห้อง) only for grades with 2+ rooms and omits single-room grades ม.2/1 and ม.6/1", () => {
    const sgsRooms = [
      { name: "ม.1/1", count: 18 },
      { name: "ม.1/2", count: 17 },
      { name: "ม.2/1", count: 20 },
      { name: "ม.3/1", count: 16 },
      { name: "ม.3/2", count: 15 },
      { name: "ม.4/1", count: 19 },
      { name: "ม.4/2", count: 18 },
      { name: "ม.4/3", count: 17 },
      { name: "ม.5/1", count: 16 },
      { name: "ม.5/2", count: 15 },
      { name: "ม.5/3", count: 14 },
      { name: "ม.6/1", count: 13 },
    ];
    const options = buildExamClassroomOptions(sgsRooms);
    expect(options.map((o) => [o.value, o.label, o.count])).toEqual([
      ["ม.1", "ม.1 (ทุกห้อง)", 35],
      ["ม.1/1", "ม.1/1", 18],
      ["ม.1/2", "ม.1/2", 17],
      ["ม.2/1", "ม.2/1", 20],
      ["ม.3", "ม.3 (ทุกห้อง)", 31],
      ["ม.3/1", "ม.3/1", 16],
      ["ม.3/2", "ม.3/2", 15],
      ["ม.4", "ม.4 (ทุกห้อง)", 54],
      ["ม.4/1", "ม.4/1", 19],
      ["ม.4/2", "ม.4/2", 18],
      ["ม.4/3", "ม.4/3", 17],
      ["ม.5", "ม.5 (ทุกห้อง)", 45],
      ["ม.5/1", "ม.5/1", 16],
      ["ม.5/2", "ม.5/2", 15],
      ["ม.5/3", "ม.5/3", 14],
      ["ม.6/1", "ม.6/1", 13],
    ]);
    expect(options.some((o) => o.value === "ม.2")).toBe(false);
    expect(options.some((o) => o.value === "ม.6")).toBe(false);
  });

  it("preserves literal single-room grade entries without inventing (ทุกห้อง)", () => {
    const options = buildExamClassroomOptions([
      { name: "ม.1", count: 1 },
      { name: "ม.1/2", count: 1 },
    ]);
    expect(options.map((o) => [o.value, o.label, o.isGradeWide])).toEqual([
      ["ม.1", "ม.1", false],
      ["ม.1/2", "ม.1/2", false],
    ]);
  });

  it("matches grade-wide and single-room classrooms and validates OMR print rosters", () => {
    expect(matchesExamClassroom("ม.4/1", "ม.4")).toBe(true);
    expect(matchesExamClassroom("ม.4/3", "ม.4")).toBe(true);
    expect(matchesExamClassroom("ม.5/1", "ม.4")).toBe(false);
    expect(matchesExamClassroom("ม.4/2", "ม.4/1")).toBe(false);
    expect(formatExamClassroom("ม.4")).toBe("ม.4 (ทุกห้อง)");
    expect(formatExamClassroom("ม.4/1")).toBe("ม.4/1");
    expect(
      scoreReportContext({
        school: "โรงเรียนตัวอย่าง",
        title: "สอบกลางภาค",
        subject: "คณิตศาสตร์",
        classroom: "ม.4",
        term: 2,
        year: 2569,
      }),
    ).toBe("วิชาคณิตศาสตร์ · ม.4 (ทุกห้อง) · ภาคเรียนที่ 2 / 2569");

    const gradeLayout: SheetLayout = {
      ...defaultLayout,
      printStyle: "school-grid-portrait",
      classroom: "ม.4",
    };
    const roomLayout: SheetLayout = {
      ...gradeLayout,
      classroom: "ม.4/1",
    };
    const m4Students = [
      {
        id: "1",
        student_code: "04101",
        full_name: "นายก หนึ่ง",
        classroom_name: "ม.4/1",
        number: 1,
      },
      {
        id: "2",
        student_code: "04201",
        full_name: "นายข สอง",
        classroom_name: "ม.4/2",
        number: 1,
      },
    ];
    expect(printStudentErrors(gradeLayout, m4Students)).toEqual([]);
    expect(
      printStudentErrors(gradeLayout, [
        ...m4Students,
        {
          id: "3",
          student_code: "05101",
          full_name: "นายค ห้า",
          classroom_name: "ม.5/1",
          number: 1,
        },
      ]),
    ).toEqual(["นักเรียน 05101 ไม่อยู่ในชั้น ม.4 (ทุกห้อง)"]);
    expect(printStudentErrors(roomLayout, m4Students)).toEqual([
      "นักเรียน 04201 ไม่อยู่ในชั้น ม.4/1",
    ]);
  });
});

describe("grade-level exams SQL migration 029", { timeout: 60000 }, () => {
  let f: Awaited<ReturnType<typeof examReviewFixture>>;
  let studentsByCode: Map<string, string>;
  let legacyExamId: string;

  const baseConfig = (classroom: string, title: string) => ({
    title,
    subject: "คณิตศาสตร์",
    classroom,
    examType: "กลางภาค",
    questionCount: 20,
    choiceCount: 4,
    year: 2569,
    term: 2,
    passingPercent: 50,
    answerKey: Array.from({ length: 20 }, (_, i) => ({
      question: i + 1,
      correct: "A",
      points: 1,
    })),
  });

  const makeIdentity = (
    examId: string,
    config: ReturnType<typeof baseConfig>,
    version = 1,
  ) =>
    createSetIdentity({
      ...defaultLayout,
      printStyle: "school",
      instructions:
        "ตรวจข้อมูลนักเรียน ใช้ดินสอ 2B ฝนคำตอบให้เต็มวง เพียงหนึ่งคำตอบต่อข้อ",
      school: "พื้นที่ส่วนตัว",
      examId,
      examVersion: version,
      title: config.title,
      subject: config.subject,
      classroom: config.classroom,
      examType: config.examType,
      term: config.term,
      year: config.year,
      answerKeySignature: JSON.stringify(config.answerKey),
    });

  const saveScan = async (
    examId: string,
    token: string,
    studentCode: string | null,
    config: ReturnType<typeof baseConfig>,
  ) => {
    const upload = await f.rpc<{ id: string; processed_path: string }>(
      teacherA,
      "reserve_scan_upload",
      {
        school_id: f.schoolA,
        exam_id: examId,
        request_id: crypto.randomUUID(),
        payload_hash: "b".repeat(64),
      },
    );
    await f.asUser(
      teacherA,
      "insert into storage.objects(bucket_id,name) values('scan-images',$1)",
      [upload.processed_path],
    );
    const digits = studentCode
      ? [...studentCode].map((value, digit) => ({
          digit,
          value,
          state: "valid",
          fills: Array.from({ length: 10 }, (_, n) =>
            n === Number(value) ? 90 : 0,
          ),
        }))
      : Array.from({ length: 5 }, (_, digit) => ({
          digit,
          value: null,
          state: "blank",
          fills: Array(10).fill(0),
        }));
    const scans = await f.rpc<{ id: string }[]>(teacherA, "save_scan_batch", {
      school_id: f.schoolA,
      upload_id: upload.id,
      paper: "single",
      records: [
        {
          token,
          slot: 0,
          student_code: studentCode,
          digits,
          answers: config.answerKey.map((k) => ({
            question: k.question,
            choice: "A",
            state: "valid",
            fills: [90, 0, 0, 0],
            confidence: 0.99,
          })),
        },
      ],
    });
    return scans[0].id;
  };

  beforeAll(async () => {
    f = await examReviewFixture();
    // Create a legacy single-room exam before testing 029 idempotency.
    const legacy = await f.exam(0, undefined, 1, { title: "ข้อสอบเก่า ม.1/1" });
    await f.confirm(legacy.scanId);
    legacyExamId = legacy.examId;

    // Seed multi-room ม.4 (ม.4/1, ม.4/2, ม.4/3), single-room ม.2/1, ม.5/1, and an inactive-only ม.3/1.
    const imported = await f.rpc<{ id: string; student_code: string }[]>(
      teacherA,
      "import_students",
      {
        school_id: f.schoolA,
        filename: "grade-wide-fixture.csv",
        students: [
          {
            student_code: "04101",
            prefix: "นาย",
            first_name: "สี่หนึ่ง",
            last_name: "หนึ่ง",
            classroom_name: "ม.4/1",
            number: 1,
          },
          {
            student_code: "04102",
            prefix: "นางสาว",
            first_name: "สี่หนึ่ง",
            last_name: "สอง",
            classroom_name: "ม.4/1",
            number: 2,
          },
          {
            student_code: "04201",
            prefix: "นาย",
            first_name: "สี่สอง",
            last_name: "หนึ่ง",
            classroom_name: "ม.4/2",
            number: 1,
          },
          {
            student_code: "04301",
            prefix: "นางสาว",
            first_name: "สี่สาม",
            last_name: "หนึ่ง",
            classroom_name: "ม.4/3",
            number: 1,
          },
          {
            student_code: "04399",
            prefix: "นาย",
            first_name: "สี่สาม",
            last_name: "ลาออก",
            classroom_name: "ม.4/3",
            number: 9,
          },
          {
            student_code: "05101",
            prefix: "นาย",
            first_name: "ห้าหนึ่ง",
            last_name: "หนึ่ง",
            classroom_name: "ม.5/1",
            number: 1,
          },
          {
            student_code: "02101",
            prefix: "เด็กชาย",
            first_name: "สองหนึ่ง",
            last_name: "หนึ่ง",
            classroom_name: "ม.2/1",
            number: 1,
          },
          {
            student_code: "03101",
            prefix: "เด็กชาย",
            first_name: "สามหนึ่ง",
            last_name: "ลาออก",
            classroom_name: "ม.3/1",
            number: 1,
          },
        ],
      },
    );
    studentsByCode = new Map(imported.map((s) => [s.student_code, s.id]));
    await f.db.query(
      "update public.students set active=false where school_id=$1 and student_code in ('04399','03101')",
      [f.schoolA],
    );
  }, 60000);

  afterAll(async () => {
    await f?.db.close();
  });

  it("re-runs migration 029 idempotently without affecting historical exams", async () => {
    const sql029 = await readFile(
      "supabase/migrations/202612020029_grade_level_exams.sql",
      "utf8",
    );
    await expect(f.db.exec(sql029)).resolves.toBeDefined();

    const versions = (
      await f.db.query<{ version: string }>(
        "select version from private.app_installation where version='202612020029'",
      )
    ).rows;
    expect(versions).toHaveLength(1);

    const legacyProgress = await f.rpc<ExamReviewProgress>(
      teacherA,
      "get_workspace_read_model",
      {
        school_id: f.schoolA,
        view: "exam_progress",
        examId: legacyExamId,
      },
    );
    expect(legacyProgress.counts).toEqual({
      confirmed: 1,
      pending: 0,
      missing: 1,
      unidentified: 0,
    });
  });

  it("validates grade-wide vs inactive/empty classrooms and runs full print, scan, progress, and MathQuest publish flow", async () => {
    // Reject inactive-only ม.3 and empty ม.6
    await expect(
      f.rpc(teacherA, "create_exam_draft", {
        ...baseConfig("ม.3", "สอบชั้นที่ลาออกหมด"),
        school_id: f.schoolA,
      }),
    ).rejects.toThrow("CLASSROOM_NOT_IN_ROSTER");
    await expect(
      f.rpc(teacherA, "create_exam_draft", {
        ...baseConfig("ม.6", "สอบชั้นที่ไม่มีนักเรียน"),
        school_id: f.schoolA,
      }),
    ).rejects.toThrow("CLASSROOM_NOT_IN_ROSTER");

    // Create grade-wide ม.4 exam and single-room ม.4/1 exam
    const gradeConfig = baseConfig("ม.4", "สอบกลางภาค ม.4 รวมทุกห้อง");
    const gradeExam = await f.rpc<{ id: string }>(
      teacherA,
      "create_exam_draft",
      { ...gradeConfig, school_id: f.schoolA },
    );
    const roomConfig = baseConfig("ม.4/1", "สอบย่อย ม.4/1");
    const roomExam = await f.rpc<{ id: string }>(
      teacherA,
      "create_exam_draft",
      { ...roomConfig, school_id: f.schoolA },
    );

    // Before printing: summary, exam_roster, exam_progress all reflect 4 active ม.4 students (excluding departed 04399 and ม.5/1)
    const preSummary = await f.rpc<WorkspaceSummary>(
      teacherA,
      "get_workspace_read_model",
      { school_id: f.schoolA, view: "summary" },
    );
    expect(
      preSummary.exams.find((e) => e.id === gradeExam.id),
    ).toMatchObject({
      students: 4,
      scanned: 0,
      reviewProgress: { confirmed: 0, pending: 0, missing: 4, unidentified: 0 },
    });
    expect(preSummary.exams.find((e) => e.id === roomExam.id)).toMatchObject({
      students: 2,
      scanned: 0,
      reviewProgress: { confirmed: 0, pending: 0, missing: 2, unidentified: 0 },
    });

    const preRoster = await f.rpc<{
      students: { student_code: string; classroom_name: string }[];
      total: number;
    }>(teacherA, "get_workspace_read_model", {
      school_id: f.schoolA,
      view: "exam_roster",
      examId: gradeExam.id,
    });
    expect(preRoster.total).toBe(4);
    expect(
      preRoster.students.map((s) => [s.classroom_name, s.student_code]),
    ).toEqual([
      ["ม.4/1", "04101"],
      ["ม.4/1", "04102"],
      ["ม.4/2", "04201"],
      ["ม.4/3", "04301"],
    ]);

    // Single-room exam ม.4/1 MUST block printing a ม.4/2 student
    const roomIdentity = await makeIdentity(roomExam.id, roomConfig);
    await expect(
      f.rpc(teacherA, "register_omr_print", {
        school_id: f.schoolA,
        request_id: crypto.randomUUID(),
        identity_json: JSON.stringify(roomIdentity.snapshot),
        student_ids: [studentsByCode.get("04201")!],
      }),
    ).rejects.toThrow("PRINT_STUDENT_NOT_IN_CLASS");

    // Grade-wide exam ม.4 MUST block printing a ม.5/1 student
    const gradeIdentity = await makeIdentity(gradeExam.id, gradeConfig);
    await expect(
      f.rpc(teacherA, "register_omr_print", {
        school_id: f.schoolA,
        request_id: crypto.randomUUID(),
        identity_json: JSON.stringify(gradeIdentity.snapshot),
        student_ids: [studentsByCode.get("05101")!],
      }),
    ).rejects.toThrow("PRINT_STUDENT_NOT_IN_CLASS");

    // Grade-wide exam ม.4 allows printing students across ม.4/1, ม.4/2, ม.4/3 and preserves each real classroom
    const printed = await f.rpc<{
      sheets: { studentCode: string; classroom: string }[];
    }>(teacherA, "register_omr_print", {
      school_id: f.schoolA,
      request_id: crypto.randomUUID(),
      identity_json: JSON.stringify(gradeIdentity.snapshot),
      student_ids: [
        studentsByCode.get("04101")!,
        studentsByCode.get("04201")!,
        studentsByCode.get("04301")!,
      ],
    });
    expect(printed.sheets.map((s) => [s.studentCode, s.classroom])).toEqual([
      ["04101", "ม.4/1"],
      ["04201", "ม.4/2"],
      ["04301", "ม.4/3"],
    ]);

    // Verify frozen exam_student_roster contains all 4 active ม.4 students with real rooms
    const frozenRows = (
      await f.db.query<{ student_code: string; classroom_name: string }>(
        "select student_code, classroom_name from public.exam_student_roster where school_id=$1 and exam_id=$2 order by classroom_name, student_code",
        [f.schoolA, gradeExam.id],
      )
    ).rows;
    expect(frozenRows).toEqual([
      { student_code: "04101", classroom_name: "ม.4/1" },
      { student_code: "04102", classroom_name: "ม.4/1" },
      { student_code: "04201", classroom_name: "ม.4/2" },
      { student_code: "04301", classroom_name: "ม.4/3" },
    ]);

    // Scan students from ม.4/1 (confirmed), ม.4/2 (confirmed), and ม.4/3 (pending via manual identify)
    const scan41 = await saveScan(
      gradeExam.id,
      gradeIdentity.token,
      "04101",
      gradeConfig,
    );
    const scan42 = await saveScan(
      gradeExam.id,
      gradeIdentity.token,
      "04201",
      gradeConfig,
    );
    const scanUnidentified = await saveScan(
      gradeExam.id,
      gradeIdentity.token,
      null,
      gradeConfig,
    );
    await f.confirm(scan41);
    await f.confirm(scan42);

    // Identify unidentified scan as 04301 (ม.4/3) — should succeed; trying 05101 (ม.5/1) must fail
    await expect(
      f.rpc(teacherA, "review_scan", {
        school_id: f.schoolA,
        scanId: scanUnidentified,
        revision: 1,
        action: "identify",
        studentCode: "05101",
        reason: "ทดสอบข้ามชั้น",
      }),
    ).rejects.toThrow("STUDENT_NOT_IN_EXAM");
    await f.rpc(teacherA, "review_scan", {
      school_id: f.schoolA,
      scanId: scanUnidentified,
      revision: 1,
      action: "identify",
      studentCode: "04301",
      reason: "ระบุนักเรียน ม.4/3",
    });

    // Check scan_records.student_identity preserved each student's real room
    const identities = (
      await f.db.query<{
        code: string;
        classroom: string;
      }>(
        "select student_identity->>'studentCode' as code, student_identity->>'classroom' as classroom from public.scan_records where school_id=$1 and exam_id=$2 order by code",
        [f.schoolA, gradeExam.id],
      )
    ).rows;
    expect(identities).toEqual([
      { code: "04101", classroom: "ม.4/1" },
      { code: "04201", classroom: "ม.4/2" },
      { code: "04301", classroom: "ม.4/3" },
    ]);

    // Check exam_progress counts, room metadata, ordering, and classroom search
    const progress = await f.rpc<ExamReviewProgress>(
      teacherA,
      "get_workspace_read_model",
      {
        school_id: f.schoolA,
        view: "exam_progress",
        examId: gradeExam.id,
        status: "all",
      },
    );
    expect(progress.counts).toEqual({
      confirmed: 2,
      pending: 1,
      missing: 1,
      unidentified: 0,
    });
    expect(
      progress.items.map((p) => [p.classroom, p.studentCode, p.status]),
    ).toEqual([
      ["ม.4/1", "04101", "verified"],
      ["ม.4/1", "04102", "missing"],
      ["ม.4/2", "04201", "verified"],
      ["ม.4/3", "04301", "needs_review"],
    ]);

    const roomSearch = await f.rpc<ExamReviewProgress>(
      teacherA,
      "get_workspace_read_model",
      {
        school_id: f.schoolA,
        view: "exam_progress",
        examId: gradeExam.id,
        status: "all",
        query: "ม.4/2",
      },
    );
    expect(roomSearch.items.map((p) => p.studentCode)).toEqual(["04201"]);

    // Verify CheckRean (MathQuest) publication preview & wire contract 1.0
    await f.connect();
    const status = await f.rpc<{
      publication: {
        preview: {
          metadata: { classroom: string; title: string };
          confirmedCount: number;
          reviewCount: number;
          blocked: string | null;
          fingerprint: string | null;
        };
      };
    }>(teacherA, "get_mathquest_status", {
      school_id: f.schoolA,
      exam_id: gradeExam.id,
      preview: "true",
    });
    expect(status.publication.preview).toMatchObject({
      metadata: { classroom: "ม.4", title: gradeConfig.title },
      confirmedCount: 2,
      reviewCount: 1,
      blocked: null,
    });
    expect(status.publication.preview.fingerprint).toBeTruthy();

    // Publish confirmed scores to outbox and validate strictly against wire contract 1.0 (scoreEventSchema)
    await f.rpc(teacherA, "command_mathquest_publication", {
      school_id: f.schoolA,
      exam_id: gradeExam.id,
      action: "publish",
      request_id: crypto.randomUUID(),
      consent: true,
      preview_fingerprint: status.publication.preview.fingerprint,
    });
    const outbox = (
      await f.db.query<{ payload_text: string }>(
        "select payload_text from public.score_sync_outbox where source_workspace_id=$1 and source_exam_id=$2",
        [f.schoolA, gradeExam.id],
      )
    ).rows;
    expect(outbox).toHaveLength(1);
    const parsedEvent = scoreEventSchema.parse(
      JSON.parse(outbox[0].payload_text),
    );
    expect(parsedEvent.exam.classroom).toBe("ม.4");
    expect(parsedEvent.results.map((r) => r.student_code)).toEqual([
      "04101",
      "04201",
    ]);
    expect(
      parsedEvent.results.every((r) => /^[0-9]{5}$/.test(r.student_code)),
    ).toBe(true);
  });
});
