import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import type { Exam } from "@/types/exam";

export function ExamRosterLink({ exam }: { exam: Exam }) {
  return (
    <Link
      href={`/exams/${exam.id}?view=roster`}
      className="exam-roster-link"
      aria-label={`ดูรายชื่อ ${exam.title} สแกนแล้ว ${exam.scanned} จาก ${exam.students} คน`}
    >
      <strong className="tabular">
        {exam.scanned} / {exam.students}
      </strong>
      <small>
        ดูรายชื่อ <ArrowUpRight size={14} aria-hidden="true" />
      </small>
    </Link>
  );
}
