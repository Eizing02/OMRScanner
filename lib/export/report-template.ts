import type {
  ScoreAnswerDetail,
  ScoreExportRow,
  ScoreReportDetails,
} from "@/types/export";

/**
 * Generates a vector PDF score report with full Thai OpenType GSUB/GPOS shaping
 * via the server PDFKit renderer (with school logo and question-by-question answer key).
 */
export async function buildScoreReportPdf(
  rows: ScoreExportRow[],
  report: ScoreReportDetails,
  individual = false,
  answerDetails?: ScoreAnswerDetail[][],
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Blob> {
  const response = await fetcher("/api/export/pdf", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      rows,
      report,
      individual,
      ...(answerDetails ? { answerDetails } : {}),
    }),
  });
  if (!response.ok) {
    let message = "สร้างรายงาน PDF ไม่สำเร็จ";
    try {
      const body = await response.json();
      if (body?.error?.messageTh) message = body.error.messageTh;
    } catch {
      /* Ignore non-JSON error body. */
    }
    throw new Error(message);
  }
  return response.blob();
}
