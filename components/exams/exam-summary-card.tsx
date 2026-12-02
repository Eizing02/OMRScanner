"use client";
import Link from "next/link";
import { useWorkspace } from "@/components/layout/workspace-provider";
import { PageHeading, EmptyState, Badge } from "@/components/ui/primitives";
import { ExamRoute } from "@/components/dashboard/dashboard-cards";
import { formatExamClassroom } from "@/lib/import/normalize-classroom";
import { ExamReviewProgress } from "./exam-review-progress";
export function ExamSummary({
  id,
  showRoster,
}: {
  id: string;
  showRoster: boolean;
}) {
  const { exams } = useWorkspace();
  const exam = exams.find((e) => e.id === id);
  if (!exam)
    return (
      <EmptyState
        title="ไม่พบชุดสอบ"
        description="เลือกชุดสอบที่มีอยู่ในพื้นที่ทำงาน"
      >
        <Link href="/exams" className="btn btn-primary">
          กลับคลังชุดสอบ
        </Link>
      </EmptyState>
    );
  return (
    <>
      <PageHeading
        title={exam.title}
        description={`${exam.subject} · ${formatExamClassroom(exam.classroom)} · ${exam.examType}`}
        actions={
          showRoster ? (
            !exam.archived &&
            !exam.deleting && (
              <Link className="btn btn-secondary" href={`/exams/${id}/scan`}>
                สแกนชุดนี้
              </Link>
            )
          ) : (
            <Link
              className="btn btn-primary"
              href={`/exams/${id}/omr-generate`}
            >
              ออกแบบกระดาษคำตอบ
            </Link>
          )
        }
      />
      <nav
        className="library-tabs exam-detail-navigation"
        aria-label="มุมมองชุดสอบ"
      >
        <Link
          href={`/exams/${id}`}
          aria-current={showRoster ? undefined : "page"}
        >
          รายละเอียดชุดสอบ
        </Link>
        <Link
          href={`/exams/${id}?view=roster`}
          aria-current={showRoster ? "page" : undefined}
        >
          รายชื่อและสถานะ
        </Link>
      </nav>
      {showRoster ? (
        <ExamReviewProgress key={id} exam={exam} />
      ) : (
        <section className="panel form-panel">
          <Badge tone="blue">เวอร์ชัน {exam.version}</Badge>
          <ExamRoute stage={exam.stage} />
          <div className="detail-links">
            <Link href={`/exams/${id}/answer-key`}>ดูเฉลยและคะแนน</Link>
            <Link href={`/exams/${id}/print`}>ดูตัวอย่างก่อนพิมพ์</Link>
            <Link href={`/exams/${id}/scan`}>เริ่มสแกนชุดนี้</Link>
            <Link href={`/exams/${id}/review`}>ตรวจสอบผล</Link>
            <Link href={`/exams/${id}/results`}>ส่งออกคะแนน</Link>
          </div>
        </section>
      )}
    </>
  );
}
