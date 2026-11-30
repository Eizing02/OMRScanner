import { afterAll, beforeAll, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { ScanImageCleanupPreview } from "@/types/scan";
import { teacherA, teacherB, owner } from "./score-integration-fixture";
import { signedPairingFixture } from "./student-roster-fixture";

let f: Awaited<ReturnType<typeof signedPairingFixture>>;
beforeAll(async () => {
  f = await signedPairingFixture();
  await f.db.exec(
    `alter table storage.objects add column metadata jsonb not null default '{"size":150000}'`,
  );
  for (const file of [
    "202611180025_word_score_export.sql",
    "202611300026_review_drafts.sql",
    "202611300027_scan_evidence_retention.sql",
    "202611300027_scan_evidence_retention.sql",
  ])
    await f.db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
}, 60000);
afterAll(async () => {
  await f?.db.close();
});

const request = <T>(action: string, extra = {}, user = teacherA) =>
  f.rpc<T>(user, "manage_scan_evidence", {
    school_id: f.schoolA,
    action,
    ...extra,
  });
async function uploadFor(scanId: string) {
  return (
    await f.db.query<{ upload_id: string; image_public_id: string }>(
      "select upload_id,image_public_id from scan_records where id=$1",
      [scanId],
    )
  ).rows[0];
}

it("preserves shared files during review or appeal and retires only evidence once eligible", async () => {
  const first = await f.exam(0);
  const second = await f.exam(1, first.examId);
  const shared = await uploadFor(first.scanId);
  await f.db.query(
    "update scan_records set upload_id=$1,slot=1,paper='a4',image_public_id=$2 where id=$3",
    [shared.upload_id, shared.image_public_id, second.scanId],
  );
  await f.confirm(first.scanId);
  await f.db.query(
    "update scan_records set confirmed_at=now()-interval '31 days' where id=$1",
    [first.scanId],
  );
  const ids = { uploadIds: [shared.upload_id] };
  expect((await request<ScanImageCleanupPreview>("preview")).items).toEqual([]);
  await expect(request("begin", ids)).rejects.toThrow("SCAN_EVIDENCE_STALE");

  await f.confirm(second.scanId);
  await f.db.query(
    "update scan_records set confirmed_at=now()-interval '31 days' where id=$1",
    [second.scanId],
  );
  await request("hold", { examId: first.examId, keep: true });
  expect(
    (await request<ScanImageCleanupPreview>("preview")).heldExams[0]?.examId,
  ).toBe(first.examId);
  await expect(request("begin", ids)).rejects.toThrow("SCAN_EVIDENCE_STALE");
  await request("hold", { examId: first.examId, keep: false });
  expect(
    (await request<ScanImageCleanupPreview>("preview")).items[0],
  ).toMatchObject({
    uploadId: shared.upload_id,
    kind: "expired",
    files: 1,
    bytes: 150000,
  });
  await expect(request("begin", ids, teacherB)).rejects.toThrow("FORBIDDEN");
  await expect(request("begin", ids, owner)).rejects.toThrow("FORBIDDEN");
  expect(await request("begin", ids)).toMatchObject({
    paths: [shared.image_public_id],
  });
  await expect(
    request("hold", { examId: first.examId, keep: true }),
  ).rejects.toThrow("SCAN_EVIDENCE_CLEANUP_PENDING");
  await expect(request("finish", ids)).rejects.toThrow(
    "SCAN_EVIDENCE_CLEANUP_PENDING",
  );

  // The test storage table stands in for an acknowledged Storage API removal.
  const removal =
    "delete from storage.objects where bucket_id='scan-images' and name=$1 returning name";
  expect(
    (await f.asUser(teacherB, removal, [shared.image_public_id])).rows,
  ).toHaveLength(0);
  expect(
    (await f.asUser(teacherA, removal, [shared.image_public_id])).rows,
  ).toHaveLength(1);
  expect(await request("finish", ids)).toMatchObject({ uploadsFinished: 1 });
  expect(await request("finish", ids)).toMatchObject({ uploadsFinished: 0 });
  expect(
    (
      await f.db.query(
        "select status,score::integer from exam_results where scan_id=any($1::uuid[]) order by scan_id",
        [[first.scanId, second.scanId]],
      )
    ).rows,
  ).toEqual([
    { status: "confirmed", score: 20 },
    { status: "confirmed", score: 20 },
  ]);
  expect(
    (
      await f.db.query(
        "select action from audit_logs where resource_id=$1 and action='remove_scan_images'",
        [shared.upload_id],
      )
    ).rows,
  ).toHaveLength(1);
}, 30000);

it("keeps recent retries and blocks writes when an abandoned image is claimed", async () => {
  const { examId } = await f.exam();
  const input = {
    school_id: f.schoolA,
    exam_id: examId,
    request_id: crypto.randomUUID(),
    payload_hash: "b".repeat(64),
  };
  const reserve = () =>
    f.rpc<{ id: string; processed_path: string }>(
      teacherA,
      "reserve_scan_upload",
      input,
    );
  const upload = await reserve();
  await f.asUser(
    teacherA,
    "insert into storage.objects(bucket_id,name) values('scan-images',$1)",
    [upload.processed_path],
  );
  const age =
    "update scan_uploads set last_attempt_at=now()-interval '8 days' where id=$1";
  await f.db.query(age, [upload.id]);
  expect((await request<ScanImageCleanupPreview>("preview")).items).toEqual([
    expect.objectContaining({ uploadId: upload.id, kind: "unused" }),
  ]);
  const ids = { uploadIds: [upload.id] };
  await reserve();
  await expect(request("begin", ids)).rejects.toThrow("SCAN_EVIDENCE_STALE");
  await f.db.query(age, [upload.id]);
  expect(await request("begin", ids)).toMatchObject({
    paths: [upload.processed_path],
  });
  await expect(reserve()).rejects.toThrow("SCAN_UPLOAD_EXPIRED");
  await expect(
    f.rpc(teacherA, "save_scan_batch", {
      school_id: f.schoolA,
      upload_id: upload.id,
      records: [],
      paper: "single",
    }),
  ).rejects.toThrow("SCAN_IMAGES_MISSING");
}, 30000);
