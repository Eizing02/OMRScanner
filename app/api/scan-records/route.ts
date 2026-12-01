import { createHash } from "node:crypto";
import { z } from "zod";
import {
  context,
  json,
  failure,
  requestBody,
  ApiError,
} from "@/lib/supabase/api";
import {
  defaultReviewReason,
  reviewInputSchema,
  batchReviewSchema,
  saveReviewBatchSchema,
  setTokenSchema,
  type LockedScanTemplate,
} from "@/types/scan";
import { decodeScanImage } from "@/lib/omr/scan-image";
import { scanRequestBody } from "@/lib/omr/scan-request";
import {
  rasterRegion,
  readSetQrDetails,
  qrAlignmentError,
  type Raster,
} from "@/lib/omr/scan-qr";
import { readOpticalMarks } from "@/lib/omr/detect-bubbles";
import { evidenceLeaf } from "@/lib/omr/scan-evidence";
import { isPortraitA4Template } from "@/lib/omr/school-grid";
import { scanDatabaseError } from "@/lib/omr/scan-errors";
import { rosterRpc } from "@/lib/import/roster-api";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const { db, schoolId } = await context();
    const params = new URL(request.url).searchParams;
    if (params.get("view") === "image_cleanup") {
      const result = await db.rpc("manage_scan_evidence", {
        input: { school_id: schoolId, action: "preview" },
      });
      if (result.error) throw scanDatabaseError(result.error.message);
      return json(result.data);
    }
    if (params.has("view")) {
      const parsed = z
        .object({
          view: z.enum([
            "summary",
            "queue",
            "detail",
            "results",
            "exam_roster",
            "exam_progress",
          ]),
          examId: z.uuid().optional(),
          id: z.uuid().optional(),
          version: z.coerce.number().int().positive().optional(),
          page: z.coerce.number().int().min(0).max(20000).default(0),
          limit: z.coerce.number().int().min(1).max(2000).default(50),
          status: z
            .enum(["needs_review", "verified", "voided", "all"])
            .optional(),
          query: z.string().max(100).optional(),
        })
        .safeParse(Object.fromEntries(params));
      if (
        !parsed.success ||
        (parsed.data.view === "detail" && !parsed.data.id) ||
        (parsed.success &&
          ["results", "exam_roster", "exam_progress"].includes(
            parsed.data.view,
          ) &&
          !parsed.data.examId) ||
        (parsed.data.view === "exam_progress" &&
          (parsed.data.limit > 100 || parsed.data.status === "voided"))
      )
        throw new ApiError(
          "INVALID_READ",
          "เลือกชุดสอบหรือรายการให้ถูกต้อง",
          422,
        );
      return json(
        await rosterRpc(db, "get_workspace_read_model", {
          ...parsed.data,
          school_id: schoolId,
        }),
      );
    }
    if (params.has("token")) {
      const token = setTokenSchema.safeParse(params.get("token"));
      if (!token.success)
        throw new ApiError("INVALID_QR", "QR ไม่ใช่กระดาษคำตอบของระบบ", 422);
      const { data, error } = await db
        .from("omr_templates")
        .select("id,exam_id,exam_version_id,set_token,layout_json,omr_json")
        .eq("school_id", schoolId)
        .eq("set_token", token.data)
        .maybeSingle();
      if (error) throw scanDatabaseError(error.message);
      if (!data) throw scanDatabaseError("QR_NOT_REGISTERED");
      return json(data);
    }
    if (params.has("media")) {
      const id = z.uuid().safeParse(params.get("media"));
      if (!id.success)
        throw new ApiError("INVALID_SCAN", "รหัสภาพไม่ถูกต้อง", 422);
      const media = await db
        .from("scan_records")
        .select(
          "image_public_id,template_id,scan_uploads(images_removed_at,image_cleanup_started_at)",
        )
        .eq("school_id", schoolId)
        .eq("id", id.data)
        .maybeSingle();
      // Existing evidence remains readable while a workspace is rolling out 027.
      const { data, error } =
        media.error && /does not exist|schema cache/.test(media.error.message)
          ? await db
              .from("scan_records")
              .select("image_public_id,template_id")
              .eq("school_id", schoolId)
              .eq("id", id.data)
              .maybeSingle()
          : media;
      if (error) throw scanDatabaseError(error.message);
      if (!data) throw new ApiError("SCAN_NOT_FOUND", "ไม่พบภาพสแกน", 404);
      const upload = (
        data as unknown as {
          scan_uploads?: {
            images_removed_at: string | null;
            image_cleanup_started_at: string | null;
          };
        }
      ).scan_uploads;
      if (upload?.images_removed_at) return json({ status: "expired" });
      if (upload?.image_cleanup_started_at) return json({ status: "cleaning" });
      const paths = [data.image_public_id];
      const signed = await db.storage
        .from("scan-images")
        .createSignedUrls(paths, 300);
      if (signed.error || !signed.data?.every((item) => item.signedUrl))
        throw new ApiError(
          "IMAGE_UNAVAILABLE",
          "โหลดภาพไม่ได้ กรุณาลองใหม่",
          503,
        );
      const locked = await db
        .from("omr_templates")
        .select("layout_json,omr_json")
        .eq("school_id", schoolId)
        .eq("id", data.template_id)
        .single();
      if (locked.error)
        throw new ApiError("TEMPLATE_MISSING", "โหลดแม่แบบไม่สำเร็จ", 500);
      return json({
        original: null,
        processed: signed.data[0].signedUrl,
        template: locked.data,
      });
    }
    const [reviews, versions] = await Promise.all([
      db.rpc("get_scan_reviews", { tenant: schoolId }),
      db
        .from("exam_versions")
        .select("exam_id,version_no,config_json,created_at")
        .eq("school_id", schoolId),
    ]);
    if (reviews.error) throw scanDatabaseError(reviews.error.message);
    if (versions.error)
      throw new ApiError("READ_FAILED", "โหลดเฉลยของผลสแกนไม่สำเร็จ", 500);
    return json({
      reviews: reviews.data,
      versions: versions.data.map((v) => ({
        ...v.config_json,
        id: v.exam_id,
        version: v.version_no,
        updatedAt: v.created_at,
        stage: 0,
        scanned: 0,
        reviewCount: 0,
        students: 0,
        archived: false,
      })),
    });
  } catch (error) {
    return failure(error);
  }
}

function hasPrintedContent(image: Raster) {
  let dark = 0,
    count = 0;
  for (let i = 0; i < image.data.length; i += 4 * 7) {
    if (
      image.data[i] < 180 &&
      image.data[i + 1] < 180 &&
      image.data[i + 2] < 180
    )
      dark++;
    count++;
  }
  return dark / count > 0.005;
}
export async function POST(request: Request) {
  const timings: string[] = [];
  let clock = performance.now();
  const mark = (name: string) => {
    const now = performance.now();
    timings.push(`${name};dur=${(now - clock).toFixed(1)}`);
    clock = now;
  };
  try {
    const { db, schoolId } = await context(true);
    mark("auth");
    const input = await scanRequestBody(request);
    mark("parse");
    const processed = await decodeScanImage(input.processed);
    mark("image");
    // Resolve the immutable registered template before touching any bubble.
    const regions =
      input.paper === "a4"
        ? [
            processed.raster,
            ...[0, 1].map((slot) => {
              const leaf = evidenceLeaf(processed.raster.width, slot, true);
              return rasterRegion(processed.raster, leaf.left, leaf.width);
            }),
          ]
        : [processed.raster];
    const reads = regions.map(readSetQrDetails);
    const tokens = reads.map((read) => read?.token ?? null);
    const first = tokens.find(Boolean);
    mark("qr");
    if (!first)
      throw new ApiError(
        "QR_NOT_FOUND",
        "อ่าน QR ไม่ได้ ถ่ายให้เห็น QR ชัดและกระดาษครบทั้งใบ",
        422,
      );
    const found = await db
      .from("omr_templates")
      .select("id,exam_id,exam_version_id,set_token,layout_json,omr_json")
      .eq("school_id", schoolId)
      .in("set_token", [
        ...new Set(tokens.filter((t): t is string => Boolean(t))),
      ]);
    if (found.error) throw scanDatabaseError(found.error.message);
    const template = (found.data ?? []).find((t) => t.set_token === first) as
      LockedScanTemplate | undefined;
    if (!template) throw scanDatabaseError("QR_NOT_REGISTERED");
    mark("template");
    const full = template.layout_json.paperMode === "full";
    const portrait = isPortraitA4Template(template.layout_json);
    if (full && input.paper !== (portrait ? "single" : "a4"))
      throw new ApiError(
        "PAPER_MODE",
        portrait
          ? "ชุดนี้ใช้ A4 แนวตั้ง เลือกกระดาษแนวตั้งแล้วปรับมุมใหม่"
          : "ชุดนี้ใช้ A4 แนวนอน เลือก A4 แนวนอนทั้งแผ่นแล้วปรับมุมใหม่",
        422,
      );
    const sheets =
      !full && input.paper === "a4" ? regions.slice(1) : [processed.raster];
    const records = sheets.flatMap((image, slot) => {
      const qr = reads[regions.indexOf(image)];
      const token = qr?.token;
      if (!token) {
        if (sheets.length === 2 && !hasPrintedContent(image)) return [];
        throw new ApiError(
          "QR_NOT_FOUND",
          `อ่าน QR ของ${sheets.length === 2 ? `ใบ${slot + 1}` : "กระดาษ"}ไม่ได้ กรุณาถ่ายใหม่`,
          422,
        );
      }
      const locked = (found.data ?? []).find((t) => t.set_token === token) as
        LockedScanTemplate | undefined;
      if (!locked) throw scanDatabaseError("QR_NOT_REGISTERED");
      if (
        locked.exam_id !== template.exam_id ||
        locked.exam_version_id !== template.exam_version_id ||
        locked.id !== template.id ||
        (input.expectedExamId && locked.exam_id !== input.expectedExamId)
      )
        throw new ApiError(
          "QR_MISMATCH",
          "QR ไม่ตรงกับชุดสอบที่เลือก หรือสองใบใช้คนละแม่แบบ กรุณาแยกสแกน",
          422,
        );
      try {
        const alignment = qrAlignmentError(image, locked, qr!);
        if (alignment) throw new Error(alignment);
        const read = readOpticalMarks(image, locked);
        return [
          {
            token,
            slot,
            student_code: read.studentCode,
            digits: read.digits,
            answers: read.answers,
          },
        ];
      } catch (error) {
        throw new ApiError(
          "OPTICAL_QUALITY",
          error instanceof Error ? error.message : "ภาพไม่ชัด กรุณาถ่ายใหม่",
          422,
        );
      }
    });
    if (!records.length)
      throw new ApiError("INVALID_SCAN", "ไม่พบกระดาษคำตอบในภาพ", 422);
    mark("omr");
    const hash = createHash("sha256")
      .update(processed.bytes)
      .update(input.paper)
      .update(template.exam_id)
      .digest("hex");
    const reserved = await db.rpc("reserve_scan_upload", {
      input: {
        school_id: schoolId,
        request_id: input.requestId,
        payload_hash: hash,
        exam_id: template.exam_id,
      },
    });
    if (reserved.error) throw scanDatabaseError(reserved.error.message);
    mark("reserve");
    const upload = reserved.data;
    if (upload.status !== "complete") {
      // Immutable upload paths make retries safe. Never upsert a saved image.
      for (const [path, bytes] of [
        [upload.processed_path, processed.bytes],
      ] as [string, Uint8Array][]) {
        const result = await db.storage
          .from("scan-images")
          .upload(path, bytes, {
            contentType: "image/jpeg",
            upsert: false,
            metadata: { scan_processing_version: processed.processingVersion },
          });
        if (result.error) {
          const existing = await db.storage.from("scan-images").download(path);
          if (
            existing.error ||
            !existing.data ||
            createHash("sha256")
              .update(Buffer.from(await existing.data.arrayBuffer()))
              .digest("hex") !==
              createHash("sha256").update(bytes).digest("hex")
          )
            throw new ApiError(
              "IMAGE_UPLOAD_FAILED",
              "บันทึกภาพไม่ได้ กรุณาลองอีกครั้ง ภาพเดิมจะไม่ถูกเขียนทับ",
              503,
            );
        }
      }
    }
    mark("storage");
    const result = await db.rpc("save_scan_batch", {
      input: {
        school_id: schoolId,
        upload_id: upload.id,
        records,
        paper: input.paper,
        replace_pending: input.replacePending,
        reason: input.reason,
      },
    });
    if (result.error) {
      const code = ["DUPLICATE_SCAN", "CONFIRMED_RESULT_EXISTS"].find((code) =>
        result.error!.message.includes(code),
      );
      if (code) {
        const audit = await db.rpc("record_duplicate_scan", {
          input: { school_id: schoolId, upload_id: upload.id, code },
        });
        if (audit.error)
          throw new ApiError(
            "AUDIT_FAILED",
            "ตรวจพบภาพซ้ำ แต่บันทึกประวัติไม่ได้ กรุณาลองใหม่ ไม่มีการเขียนทับคะแนน",
            503,
          );
      }
      throw scanDatabaseError(result.error.message);
    }
    mark("transaction");
    const response = json(result.data, 201);
    response.headers.set("Server-Timing", timings.join(", "));
    response.headers.set("X-Scan-Processing", processed.processingVersion);
    return response;
  } catch (error) {
    return failure(error);
  }
}
// Retiring a legacy original and explicitly cleaning expired evidence are
// separate commands. Both can finish a previously interrupted Storage removal.
export async function DELETE(request: Request) {
  try {
    const { db, schoolId } = await context(true);
    const raw = await requestBody(request);
    if (raw?.action === "cleanup_images") {
      const command = z
        .object({
          uploadIds: z
            .array(z.uuid().toLowerCase())
            .min(1)
            .max(50)
            .refine((ids) => new Set(ids).size === ids.length),
        })
        .safeParse(raw);
      if (!command.success)
        throw new ApiError("INVALID_REVIEW", "เลือกรายการภาพให้ถูกต้อง", 422);
      const input = { school_id: schoolId, uploadIds: command.data.uploadIds };
      const plan = await db.rpc("manage_scan_evidence", {
        input: { ...input, action: "begin" },
      });
      if (plan.error) throw scanDatabaseError(plan.error.message);
      const paths = z
        .array(z.string().startsWith(`${schoolId}/`))
        .max(100)
        .safeParse(plan.data?.paths);
      if (!paths.success)
        throw new ApiError(
          "INVALID_IMAGE_PATH",
          "ตรวจเส้นทางภาพไม่สำเร็จ",
          409,
        );
      let filesRemoved = 0;
      if (paths.data.length) {
        const removed = await db.storage.from("scan-images").remove(paths.data);
        if (removed.error)
          throw scanDatabaseError("SCAN_EVIDENCE_CLEANUP_PENDING");
        filesRemoved = removed.data.length;
      }
      const done = await db.rpc("manage_scan_evidence", {
        input: { ...input, action: "finish" },
      });
      if (done.error) throw scanDatabaseError(done.error.message);
      return json({
        removed: true,
        filesRemoved,
        uploadsFinished: done.data?.uploadsFinished,
      });
    }
    const parsed = z.object({ scanId: z.uuid() }).safeParse(raw);
    if (!parsed.success)
      throw new ApiError("INVALID_SCAN", "รหัสภาพไม่ถูกต้อง", 422);
    const input = { school_id: schoolId, scan_id: parsed.data.scanId };
    const plan = await db.rpc("retire_scan_original", { input });
    if (plan.error) throw scanDatabaseError(plan.error.message);
    if (plan.data.path) {
      if (!plan.data.path.startsWith(`${schoolId}/`))
        throw new ApiError(
          "INVALID_IMAGE_PATH",
          "ตรวจสอบเส้นทางภาพไม่สำเร็จ",
          409,
        );
      const removed = await db.storage
        .from("scan-images")
        .remove([plan.data.path]);
      if (removed.error)
        throw new ApiError(
          "ORIGINAL_CLEANUP_PENDING",
          "ลบภาพต้นฉบับยังไม่สำเร็จ ภาพตรวจและคะแนนยังคงอยู่",
          503,
        );
      const done = await db.rpc("retire_scan_original", {
        input: { ...input, finish: true },
      });
      if (done.error) throw scanDatabaseError(done.error.message);
    }
    return json({ originalRetired: true });
  } catch (error) {
    return failure(error);
  }
}
export async function PATCH(request: Request) {
  try {
    const { db, schoolId } = await context(true);
    const raw = await requestBody(request);
    if (raw?.action === "hold_images") {
      const command = z
        .object({ examId: z.uuid(), keep: z.boolean() })
        .safeParse(raw);
      if (!command.success)
        throw new ApiError("INVALID_REVIEW", "เลือกชุดสอบให้ถูกต้อง", 422);
      const result = await db.rpc("manage_scan_evidence", {
        input: { action: "hold", school_id: schoolId, ...command.data },
      });
      if (result.error) throw scanDatabaseError(result.error.message);
      return json(result.data);
    }
    if (raw?.action === "save_reviews") {
      const draft = saveReviewBatchSchema.safeParse(raw);
      if (!draft.success)
        throw new ApiError(
          "INVALID_REVIEW",
          draft.error.issues[0]?.message ?? "ตรวจข้อมูลก่อนบันทึก",
          422,
        );
      const result = await db.rpc("save_scan_review_batch", {
        input: {
          school_id: schoolId,
          items: draft.data.items,
        },
      });
      if (result.error) throw scanDatabaseError(result.error.message);
      return json(result.data);
    }
    const batch = batchReviewSchema.safeParse(raw);
    if (batch.success) {
      const result = await db.rpc(
        batch.data.action === "preview_confirm"
          ? "preview_scan_confirmation"
          : "confirm_scan_batch",
        {
          input: { ...batch.data, school_id: schoolId },
        },
      );
      if (result.error) throw scanDatabaseError(result.error.message);
      return json(result.data);
    }
    const parsed = reviewInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new ApiError(
        "INVALID_REVIEW",
        parsed.error.issues[0]?.message ?? "ตรวจข้อมูลให้ครบถ้วนก่อนบันทึก",
        422,
      );
    const reason =
      parsed.data.reason || defaultReviewReason(parsed.data.action);
    const result = await db.rpc("review_scan", {
      input: { ...parsed.data, reason, school_id: schoolId },
    });
    if (result.error) throw scanDatabaseError(result.error.message);
    return json(result.data);
  } catch (error) {
    return failure(error);
  }
}
