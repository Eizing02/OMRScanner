import { readFile } from "node:fs/promises";
import { integrationFixture, teacherA } from "./score-integration-fixture";

export async function rosterFixture(directory = false, scoped = false) {
  const f = await integrationFixture();
  for (const file of [
    "202610280013_student_history.sql",
    "202610280014_student_management.sql",
    ...(directory ? ["202610280015_school_directory.sql"] : []),
    ...(scoped ? ["202610280016_scoped_workspace_reads.sql"] : []),
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
  return f;
}

export async function signedPairingFixture() {
  const f = await rosterFixture(true, true);
  for (const file of [
    "202610280017_print_v5.sql",
    "202610280018_batch_confirmation.sql",
    "202610280019_directory_lifecycle.sql",
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
  // PGlite does not run the separate pg_cron migration.
  await f.db.exec(
    "insert into private.app_installation(version) values('202610280020')",
  );
  for (const file of [
    "202611170021_print_school_grid.sql",
    "202611170022_score_publication_preview.sql",
    "202611170023_portrait_a4.sql",
    "202611170024_mathquest_signed_pairing.sql",
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
  return f;
}

export async function examReviewFixture() {
  const f = await signedPairingFixture();
  await f.db.exec(
    `alter table storage.objects add column metadata jsonb not null default '{"size":150000}'`,
  );
  for (const file of [
    "202611180025_word_score_export.sql",
    "202611300026_review_drafts.sql",
    "202611300027_scan_evidence_retention.sql",
    "202612010028_exam_review_progress.sql",
    "202612020029_grade_level_exams.sql",
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
  return f;
}

export async function seedReviewProgressClass(
  f: Awaited<ReturnType<typeof examReviewFixture>>,
) {
  await f.rpc(teacherA, "import_students", {
    school_id: f.schoolA,
    filename: "synthetic-progress.csv",
    students: Array.from({ length: 25 }, (_, index) => ({
      student_code: `023${String(index + 1).padStart(2, "0")}`,
      prefix: "",
      first_name: `นักเรียน ${index + 1}`,
      last_name: "จำลอง",
      classroom_name: "ม.1/1",
      number: index + 3,
    })),
  });
  const exam = await f.exam(0, undefined, 1, { title: "ลำดับเลขคณิต" });
  await f.confirm(exam.scanId);
  // Seed a confirmed history for the rest of the class without extra images.
  await f.db.query(
    `with source as (select * from scan_records where id=$1),
    classmates as (
      select r.student_id,r.student_code,source.school_id,source.exam_id,
        source.exam_version_id,source.template_id,source.created_by
      from exam_student_roster r join source
        on r.school_id=source.school_id and r.exam_version_id=source.exam_version_id
      where left(r.student_code,3)='023'
    ), uploads as (
      insert into scan_uploads(school_id,exam_id,request_id,payload_hash,processed_path,status,created_by)
      select school_id,exam_id,student_id,repeat('0',64),'synthetic/'||student_code,'complete',created_by
      from classmates returning id,request_id,processed_path
    ), scans as (
      insert into scan_records(school_id,upload_id,exam_id,exam_version_id,template_id,
        student_id,raw_student_code,id_observations,slot,paper,image_public_id,scan_status,created_by,confirmed_by,confirmed_at)
      select s.school_id,u.id,s.exam_id,s.exam_version_id,s.template_id,
        s.student_id,s.student_code,'[]',0,'single',u.processed_path,'confirmed',s.created_by,s.created_by,now()
      from classmates s join uploads u on u.request_id=s.student_id
      returning id,school_id,exam_id,exam_version_id,student_id,confirmed_by,confirmed_at
    )
    insert into exam_results(school_id,scan_id,exam_id,exam_version_id,student_id,status,max_score,confirmed_by,confirmed_at)
    select school_id,id,exam_id,exam_version_id,student_id,'confirmed',20,confirmed_by,confirmed_at from scans`,
    [exam.scanId],
  );
  return exam;
}
