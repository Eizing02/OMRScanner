import { z } from "zod";
import type { Observation, ReviewItem } from "./result";
import type {
  SheetLayout,
  compileOmrTemplate,
} from "@/lib/omr/generate-template";

export const setTokenSchema = z
  .string()
  .regex(/^SAS2:[a-f0-9]{64}$/, "QR ไม่ใช่ชุดกระดาษคำตอบของระบบ");
const scanMetadata = {
  requestId: z.uuid(),
  paper: z.enum(["single", "a4"]),
  expectedExamId: z.uuid().optional(),
  replacePending: z.boolean().default(false),
  reason: z.string().trim().max(500).default(""),
};
export const scanMetadataSchema = z
  .object(scanMetadata)
  .superRefine((v, ctx) => {
    if (v.replacePending && v.reason.length < 3)
      ctx.addIssue({
        code: "custom",
        message: "ระบุเหตุผลก่อนแทนที่ผลที่ยังไม่ยืนยัน",
      });
  });
export const scanInputSchema = z
  .object({
    ...scanMetadata,
    original: z
      .string()
      .max(2_800_000)
      .regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/)
      .optional(), // Legacy clients may send it; never persist new originals.
    processed: z
      .string()
      .max(2_800_000)
      .regex(/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/),
  })
  .superRefine((v, ctx) => {
    if (v.replacePending && v.reason.length < 3)
      ctx.addIssue({
        code: "custom",
        message: "ระบุเหตุผลก่อนแทนที่ผลที่ยังไม่ยืนยัน",
      });
  });
export function defaultReviewReason(
  action: "correct" | "identify" | "confirm" | "reject",
) {
  if (action === "correct") return "ครูตรวจเลือกคำตอบจากภาพสแกน";
  if (action === "identify") return "ครูระบุตัวนักเรียนจากภาพสแกน";
  if (action === "reject") return "ครูยืนยันนำภาพออกจากคิวตรวจ";
  return "";
}
export const reviewInputSchema = z
  .object({
    scanId: z.uuid(),
    revision: z.number().int().positive(),
    action: z.enum(["correct", "identify", "confirm", "reject"]),
    question: z.number().int().min(1).max(60).optional(),
    choice: z.enum(["A", "B", "C", "D", "E"]).nullable().optional(),
    studentCode: z
      .string()
      .regex(/^\d{5}$/, "รหัสต้องครบ 5 หลัก")
      .optional(),
    reason: z.string().trim().max(500).default(""),
  })
  .superRefine((v, ctx) => {
    if (v.action === "correct" && (!v.question || v.choice === undefined))
      ctx.addIssue({ code: "custom", message: "เลือกข้อและคำตอบที่แก้ไข" });
    if (v.action === "identify" && !v.studentCode)
      ctx.addIssue({ code: "custom", message: "เลือกรหัสนักเรียนก่อนบันทึก" });
  });
export const REVIEW_BATCH_LIMIT = 50;
const reviewDraftSchema = z
  .object({
    scanId: z.uuid().toLowerCase(),
    revision: z.number().int().positive(),
    requestId: z.uuid().toLowerCase(),
    studentCode: z
      .string()
      .regex(/^\d{5}$/)
      .optional(),
    corrections: z
      .array(
        z.object({
          question: z.number().int().min(1).max(60),
          choice: z.enum(["A", "B", "C", "D", "E"]).nullable(),
        }),
      )
      .max(60),
    confirm: z.boolean(),
  })
  .superRefine((entry, ctx) => {
    if (
      new Set(entry.corrections.map((c) => c.question)).size !==
      entry.corrections.length
    )
      ctx.addIssue({ code: "custom", message: "พบข้อที่แก้ไขซ้ำ" });
    if (!entry.corrections.length && !entry.studentCode && !entry.confirm)
      ctx.addIssue({ code: "custom", message: "ยังไม่มีการแก้ไขให้บันทึก" });
  });
export const saveReviewBatchSchema = z
  .object({
    action: z.literal("save_reviews"),
    items: z.array(reviewDraftSchema).min(1).max(REVIEW_BATCH_LIMIT),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.items.map((i) => i.scanId)).size !== value.items.length)
      ctx.addIssue({ code: "custom", message: "รายการซ้ำ" });
  });
export type ReviewDraftInput = z.infer<typeof reviewDraftSchema>;
export type ReviewDraftOutcome = {
  scanId: string;
  saved: boolean;
  confirmed: boolean;
  reason?: string;
};
export const batchReviewSchema = z
  .object({
    action: z.enum(["preview_confirm", "confirm_batch"]),
    items: z
      .array(
        z.object({
          scanId: z.uuid(),
          revision: z.number().int().positive().optional(),
        }),
      )
      .min(1)
      .max(REVIEW_BATCH_LIMIT),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.items.map((i) => i.scanId)).size !== value.items.length)
      ctx.addIssue({ code: "custom", message: "รายการซ้ำ" });
    if (
      value.action === "confirm_batch" &&
      value.items.some((i) => !i.revision)
    )
      ctx.addIssue({ code: "custom", message: "โหลดรายการล่าสุดก่อนยืนยัน" });
  });
export type ConfirmationCandidate = {
  scanId: string;
  revision: number;
  name: string;
  studentCode: string;
  ready: boolean;
  reason: string;
  score: number;
  maxScore: number;
  blankCount: number;
  multipleCount: number;
};
export type LockedScanTemplate = {
  id: string;
  exam_id: string;
  exam_version_id: string;
  set_token: string;
  layout_json: SheetLayout;
  omr_json: ReturnType<typeof compileOmrTemplate>;
};
export type DigitRead = {
  digit: number;
  value: number | null;
  state: Observation["state"];
  fills: number[];
};
export type OpticalRead = {
  studentCode: string | null;
  digits: DigitRead[];
  answers: (Observation & { fills: number[]; confidence: number })[];
};
export type ScanReceipt = {
  id: string;
  studentCode: string | null;
  name: string;
  score: number;
  maxScore: number;
};
export type StoredReview = ReviewItem & {
  revision: number;
  templateId: string;
  originalPath: string | null;
  processedPath: string;
  slot: number;
  paper: "single" | "a4";
  idObservations: DigitRead[];
};

export type ScanImageCleanupPreview = {
  items: {
    uploadId: string;
    examId: string | null;
    title: string;
    kind: "unused" | "expired" | "resume";
    files: number;
    bytes: number;
  }[];
  heldExams: { examId: string; title: string }[];
};
