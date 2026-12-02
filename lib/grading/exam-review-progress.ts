import { matchesExamClassroom } from "@/lib/import/normalize-classroom";
import type { Exam, ExamReviewCounts } from "@/types/exam";
import type { ReviewItem } from "@/types/result";
import type { ExamReviewPerson } from "@/types/roster";
import { studentFullName, type Student } from "@/types/student";

export function demoExamReviewProgress(
  exam: Exam,
  students: Student[],
  reviews: ReviewItem[],
) {
  const byCode = new Map<string, ReviewItem>();
  const rejected = new Set<string>();
  let unidentifiedScanId: string | null = null;
  let unidentified = 0;
  for (const review of reviews) {
    if (review.examId !== exam.id) continue;
    if (review.status === "voided") rejected.add(review.studentCode);
    else if (review.studentCode) byCode.set(review.studentCode, review);
    else if (review.status === "needs_review" || review.status === "scanned") {
      unidentified++;
      unidentifiedScanId ??= review.id;
    }
  }
  const counts: ExamReviewCounts = {
    confirmed: 0,
    pending: 0,
    missing: 0,
    unidentified,
  };
  const items = students
    .filter(
      (student) =>
        student.active !== false &&
        matchesExamClassroom(student.classroom_name, exam.classroom),
    )
    .map((student): ExamReviewPerson => {
      const review = byCode.get(student.student_code);
      const verified =
        review?.status === "verified" || review?.status === "published";
      if (verified) counts.confirmed++;
      else if (review) counts.pending++;
      else counts.missing++;
      return {
        studentId: student.id,
        studentCode: student.student_code,
        classroom: student.classroom_name,
        name: studentFullName(student),
        number: student.number ?? null,
        status: verified ? "verified" : review ? "needs_review" : "missing",
        scanId: review?.id ?? null,
        hasRejected: !review && rejected.has(student.student_code),
      };
    });
  return { counts, items, unidentifiedScanId };
}
