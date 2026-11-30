import { afterAll, beforeAll, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { teacherA, teacherB, owner } from "./score-integration-fixture";
import { signedPairingFixture } from "./student-roster-fixture";
import type { ReviewDraftInput, ReviewDraftOutcome } from "@/types/scan";

let f: Awaited<ReturnType<typeof signedPairingFixture>>;
beforeAll(async () => {
  f = await signedPairingFixture();
  for (const file of [
    "202611180025_word_score_export.sql",
    "202611300026_review_drafts.sql",
    "202611300026_review_drafts.sql",
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
}, 60000);
afterAll(async () => {
  await f?.db.close();
});
function save(items: ReviewDraftInput[], actor = teacherA) {
  return f.rpc<ReviewDraftOutcome[]>(actor, "save_scan_review_batch", {
    school_id: f.schoolA,
    items,
  });
}

it("saves edits and explicit confirmation across students, preserves raw evidence and safely replays", async () => {
  const { scanId: checked, examId } = await f.exam(0);
  const { scanId: blank } = await f.exam(1, examId);
  const { scanId: stale } = await f.exam(0);
  const { scanId: wrongChoice } = await f.exam(1);
  const { scanId: wrongIdentity } = await f.exam(0);
  const { scanId: identity } = await f.exam(1);
  await f.db.query(
    "update detected_answers set detection_status='ambiguous',detected_answer=null where scan_id=$1 and question_number in (1,4)",
    [checked],
  );
  await f.db.query("select private.recalculate_scan($1)", [checked]);
  await f.db.query(
    "update scan_records set student_id=null,sheet_id=null where id=$1",
    [identity],
  );
  await f.db.query("update exam_results set student_id=null where scan_id=$1", [
    identity,
  ]);
  const make = (
    scanId: string,
    extra: Partial<ReviewDraftInput> = {},
  ): ReviewDraftInput => ({
    scanId,
    revision: 1,
    requestId: crypto.randomUUID(),
    corrections: [{ question: 1, choice: "B" }],
    confirm: false,
    ...extra,
  });
  const edits = [
    make(checked, {
      confirm: true,
      corrections: [
        { question: 1, choice: "A" },
        { question: 2, choice: "B" },
      ],
    }),
    make(blank, {
      corrections: Array.from({ length: 20 }, (_, i) => ({
        question: i + 1,
        choice: null,
      })),
    }),
    make(stale, { revision: 7 }),
    make(wrongChoice, {
      corrections: [
        { question: 1, choice: "B" },
        { question: 2, choice: "E" },
      ],
    }),
    make(wrongIdentity, { studentCode: "99999" }),
    make(identity, { confirm: true, studentCode: "00124" }),
  ];
  expect(await save(edits)).toEqual([
    {
      scanId: checked,
      saved: true,
      confirmed: false,
      reason: "UNRESOLVED_ANSWERS",
    },
    { scanId: blank, saved: true, confirmed: false },
    { scanId: stale, saved: false, confirmed: false, reason: "STALE_REVIEW" },
    {
      scanId: wrongChoice,
      saved: false,
      confirmed: false,
      reason: "INVALID_CORRECTION",
    },
    {
      scanId: wrongIdentity,
      saved: false,
      confirmed: false,
      reason: "STUDENT_NOT_IN_EXAM",
    },
    { scanId: identity, saved: true, confirmed: true },
  ]);
  expect((await save(edits)).map((r) => r.saved)).toEqual([
    true,
    true,
    false,
    false,
    false,
    true,
  ]);
  await expect(save(edits, teacherB)).rejects.toThrow("FORBIDDEN");
  await expect(save(edits, owner)).rejects.toThrow("FORBIDDEN");
  expect((await save([{ ...edits[0], confirm: false }]))[0].reason).toBe(
    "REVIEW_REQUEST_CONFLICT",
  );
  expect((await save([make(identity, { revision: 3 })]))[0].reason).toBe(
    "RESULT_LOCKED",
  );
  const finish = make(checked, {
    revision: 2,
    confirm: true,
    corrections: [{ question: 4, choice: null }],
  });
  expect(await save([finish])).toEqual([
    { scanId: checked, saved: true, confirmed: true },
  ]);
  expect(await save([finish])).toEqual([
    { scanId: checked, saved: true, confirmed: true },
  ]);
  expect(
    (
      await f.db.query(
        "select status,score::integer,blank_count from exam_results where scan_id=$1",
        [blank],
      )
    ).rows[0],
  ).toEqual({ status: "pending_review", score: 0, blank_count: 20 });
  expect(
    (
      await f.db.query(
        "select status,score::integer,blank_count from exam_results where scan_id=$1",
        [checked],
      )
    ).rows[0],
  ).toEqual({ status: "confirmed", score: 18, blank_count: 1 });
  expect(
    (
      await f.db.query(
        "select detection_status,detected_answer,corrected_answer from detected_answers where scan_id=$1 and question_number=1",
        [checked],
      )
    ).rows[0],
  ).toEqual({
    detection_status: "ambiguous",
    detected_answer: null,
    corrected_answer: "A",
  });
  expect(
    (
      await f.db.query(
        "select action,count(*)::integer as count from audit_logs where resource_id=$1 and action in ('manual_correct_answer','confirm_result') group by action order by action",
        [checked],
      )
    ).rows,
  ).toEqual([
    { action: "confirm_result", count: 1 },
    { action: "manual_correct_answer", count: 3 },
  ]);
  expect(
    (
      await f.db.query(
        "select count(*)::integer as count from detected_answers where scan_id in ($1,$2,$3) and manually_corrected",
        [stale, wrongChoice, wrongIdentity],
      )
    ).rows[0],
  ).toEqual({ count: 0 });
}, 30000);
