import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ApiError,
  context,
  failure,
  requestBody,
} from "@/lib/supabase/api";
import { renderScoreReportPdfBuffer } from "@/lib/export/report-pdf";

export const runtime = "nodejs";

const answerDetailSchema = z.object({
  question: z.number().int().min(1).max(60),
  studentChoice: z.string().max(10).nullable(),
  correctChoice: z.string().max(10),
  state: z.enum(["valid", "blank", "multiple", "ambiguous", "unreadable"]),
  awarded: z.number().min(0).max(1000),
  maxPoints: z.number().min(0).max(1000),
});

const pdfExportRequestSchema = z.object({
  rows: z
    .array(z.record(z.string().max(64), z.union([z.string().max(240), z.number()])))
    .min(1)
    .max(500),
  report: z.object({
    school: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(160),
    subject: z.string().trim().min(1).max(100),
    classroom: z.string().max(40),
    term: z.number().int().min(1).max(3),
    year: z.number().int().min(2500).max(2700),
    passingPercent: z.number().min(0).max(100).optional(),
    logo: z.string().max(7 * 1024 * 1024).nullable().optional(),
  }),
  individual: z.boolean().default(false),
  answerDetails: z.array(z.array(answerDetailSchema).max(60)).max(500).optional(),
});

async function resolveSafeLogoBytes(
  logoInput: string | null | undefined,
  connected?: Awaited<ReturnType<typeof context>> | null,
): Promise<Buffer | null> {
  // 1. Authenticated workspace's private Storage school logo (SSRF-safe)
  if (connected) {
    try {
      const school = await connected.db
        .from("schools")
        .select("logo_image_public_id,logo_image_url")
        .eq("id", connected.schoolId)
        .maybeSingle();
      const path = school.data?.logo_image_public_id;
      if (path && path.startsWith(`${connected.schoolId}/`)) {
        const downloaded = await connected.db.storage
          .from("school-logos")
          .download(path);
        if (!downloaded.error && downloaded.data) {
          return Buffer.from(await downloaded.data.arrayBuffer());
        }
      }
    } catch {
      /* Continue to local asset / data URL fallback if private logo unavailable. */
    }
  }

  // 2. Inline data URL (e.g. demo workspace uploaded logo)
  if (logoInput) {
    const match = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(
      logoInput,
    );
    if (match) {
      const buf = Buffer.from(match[1], "base64");
      if (buf.byteLength <= 5 * 1024 * 1024) return buf;
    }
  }

  // 3. Built-in default school logo asset when explicitly referenced or in demo
  if (logoInput === "/omr-assets/school-logo.png") {
    try {
      return await readFile(
        resolve(process.cwd(), "public", "omr-assets", "school-logo.png"),
      );
    } catch {
      return null;
    }
  }

  return null;
}

export async function POST(request: Request) {
  try {
    const configured = Boolean(
      process.env.NEXT_PUBLIC_SUPABASE_URL &&
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    );
    const demoAllowed =
      process.env.NODE_ENV !== "production" ||
      process.env.NEXT_PUBLIC_DEMO_MODE === "true";

    let connected: Awaited<ReturnType<typeof context>> | null = null;
    if (configured) {
      connected = await context();
    } else if (!demoAllowed) {
      throw new ApiError(
        "NOT_CONFIGURED",
        "ยังไม่ได้เชื่อม Supabase กรุณาตั้งค่าระบบ",
        503,
      );
    }

    const parsed = pdfExportRequestSchema.safeParse(
      await requestBody(request, 8 * 1024 * 1024),
    );
    if (!parsed.success) {
      throw new ApiError("INVALID_EXPORT", "ข้อมูลรายงาน PDF ไม่ถูกต้อง", 422);
    }

    const logoBytes = await resolveSafeLogoBytes(
      parsed.data.report.logo,
      connected,
    );
    const pdf = await renderScoreReportPdfBuffer({
      rows: parsed.data.rows,
      report: parsed.data.report,
      individual: parsed.data.individual,
      answerDetails: parsed.data.answerDetails,
      logoBytes,
    });

    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    return failure(error);
  }
}
