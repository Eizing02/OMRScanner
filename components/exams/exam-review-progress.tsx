"use client";

import { useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { useWorkspace } from "@/components/layout/workspace-provider";
import { useReviewPage } from "@/components/review/use-review-data";
import { Badge, Notice } from "@/components/ui/primitives";
import { demoExamReviewProgress } from "@/lib/grading/exam-review-progress";
import {
  compareClassrooms,
  formatExamClassroom,
  isGradeLevelClassroom,
} from "@/lib/import/normalize-classroom";
import type { Exam } from "@/types/exam";
import type { ExamReviewProgress as ProgressPage } from "@/types/roster";

const pageSize = 50;
const statuses = {
  missing: { label: "ยังไม่พบผลสแกน", tone: "amber" },
  needs_review: { label: "รอตรวจหรือยืนยัน", tone: "blue" },
  verified: { label: "ยืนยันแล้ว", tone: "green" },
} as const;

export function ExamReviewProgress({ exam }: { exam: Exam }) {
  const { mode, students, reviews } = useWorkspace();
  const [filter, setFilter] = useState<"needs_review" | "verified" | "all">(
    "needs_review",
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const query = search.trim();
  const remote = useReviewPage<ProgressPage>({
    view: "exam_progress",
    examId: exam.id,
    status: filter,
    query,
    page,
    limit: pageSize,
  });
  const demo =
    mode === "demo"
      ? demoExamReviewProgress(exam, students, reviews)
      : undefined;
  const demoMatches = demo?.items
    .filter(
      (person) =>
        (filter === "all" ||
          (person.status === "verified") === (filter === "verified")) &&
        `${person.studentCode} ${person.name} ${person.classroom ?? ""}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    )
    .sort(
      (a, b) =>
        compareClassrooms(a.classroom ?? "", b.classroom ?? "") ||
        (a.number ?? Infinity) - (b.number ?? Infinity) ||
        a.studentCode.localeCompare(b.studentCode),
    );
  const data = remote.data;
  const counts = data?.counts ?? demo?.counts ?? exam.reviewProgress;
  const total = counts
    ? counts.confirmed + counts.pending + counts.missing
    : undefined;
  const matching = data?.total ?? demoMatches?.length ?? 0;
  const items =
    data?.items ??
    demoMatches?.slice(page * pageSize, (page + 1) * pageSize) ??
    [];
  const unidentifiedId = data?.unidentifiedScanId ?? demo?.unidentifiedScanId;
  const reviewPath = `/exams/${exam.id}/review`;
  const pages = Math.max(1, Math.ceil(matching / pageSize));
  const tabs = [
    {
      id: "needs_review",
      label: "ยังไม่ได้ตรวจ",
      count: counts && counts.missing + counts.pending,
    },
    { id: "verified", label: "ตรวจแล้ว", count: counts?.confirmed },
    { id: "all", label: "ทั้งหมด", count: total },
  ] as const;

  return (
    <section
      className="panel form-panel"
      id="review-progress"
      aria-labelledby="review-progress-title"
    >
      <header className="exam-review-heading">
        <h2 id="review-progress-title">รายชื่อและสถานะการตรวจ</h2>
        {data && (
          <p className="muted">
            {data.rosterSource === "current"
              ? isGradeLevelClassroom(exam.classroom)
                ? `รายชื่อระดับชั้นปัจจุบัน · ${formatExamClassroom(exam.classroom)}`
                : "รายชื่อห้องเรียนปัจจุบัน"
              : data.rosterSource === "legacy"
                ? `รายชื่อจากข้อมูลชุดสอบเดิม · เวอร์ชัน ${data.examVersion}`
                : `ทะเบียนชุดสอบ · เวอร์ชัน ${data.examVersion}`}
          </p>
        )}
      </header>

      {counts && (
        <p className="exam-review-counts tabular">
          <strong>
            ยืนยันแล้ว {counts.confirmed} จาก {total} คน
          </strong>
          <span>รอตรวจหรือยืนยัน {counts.pending} คน</span>
          <span>ยังไม่พบผลสแกน {counts.missing} คน</span>
        </p>
      )}
      {Boolean(counts?.unidentified) && (
        <Notice tone="warning">
          ยังไม่ระบุตัวนักเรียน {counts?.unidentified} ใบ{" "}
          <Link
            className="text-button"
            href={
              unidentifiedId
                ? `${reviewPath}?item=${encodeURIComponent(unidentifiedId)}`
                : reviewPath
            }
          >
            ตรวจรหัสนักเรียน
          </Link>
        </Notice>
      )}

      <div className="exam-review-toolbar">
        <div
          className="segmented-control exam-review-filters"
          role="group"
          aria-label="กรองสถานะการตรวจ"
        >
          {tabs.map(({ id, label, count }) => (
            <button
              key={id}
              type="button"
              className={filter === id ? "active" : ""}
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
                setPage(0);
              }}
            >
              {label}
              {count !== undefined && <span className="tabular"> {count}</span>}
            </button>
          ))}
        </div>
        <label className="search-input">
          <Search size={17} aria-hidden="true" />
          <input
            type="search"
            aria-label="ค้นหานักเรียนในชุดสอบ"
            placeholder="ค้นหาชื่อหรือรหัสนักเรียน"
            maxLength={100}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(0);
            }}
          />
        </label>
      </div>

      {remote.error ? (
        <Notice tone="error">
          {remote.error}{" "}
          <button type="button" className="text-button" onClick={remote.retry}>
            ลองใหม่
          </button>
        </Notice>
      ) : remote.loading ? (
        <p className="exam-review-message muted" role="status">
          กำลังโหลดรายชื่อ…
        </p>
      ) : items.length ? (
        <ul
          className="exam-review-list"
          role="list"
          aria-label="รายชื่อนักเรียน"
        >
          {items.map((person) => {
            const state = statuses[person.status];
            return (
              <li key={person.studentId} className="exam-review-person">
                <span className="exam-review-number tabular">
                  เลขที่ {person.number ?? "—"}
                </span>
                <div className="exam-review-identity">
                  <strong>{person.name}</strong>
                  <span className="muted tabular">
                    รหัส {person.studentCode}
                    {person.classroom &&
                      (isGradeLevelClassroom(exam.classroom) ||
                        person.classroom !== exam.classroom) &&
                      ` · ${person.classroom}`}
                  </span>
                </div>
                <div className="exam-review-state">
                  <Badge tone={state.tone}>{state.label}</Badge>
                  {person.hasRejected && <small>มีใบสแกนถูกปฏิเสธ</small>}
                </div>
                {person.status === "needs_review" && person.scanId && (
                  <Link
                    className="text-button exam-review-action"
                    href={`${reviewPath}?item=${encodeURIComponent(person.scanId)}`}
                    aria-label={`เปิดใบตรวจ ${person.name}`}
                  >
                    เปิดใบตรวจ
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="exam-review-message muted" role="status">
          {query
            ? "ไม่พบชื่อหรือรหัสนักเรียนที่ค้นหา"
            : total === 0
              ? "ชุดสอบนี้ยังไม่มีรายชื่อนักเรียน"
              : page > 0
                ? "ไม่พบรายชื่อในหน้านี้"
                : filter === "needs_review"
                  ? "ตรวจครบทุกคนแล้ว"
                  : "ยังไม่มีผลที่ยืนยันแล้ว"}
        </p>
      )}

      {!remote.loading && !remote.error && (pages > 1 || page > 0) && (
        <nav
          className="roster-pagination exam-review-pagination"
          aria-label="หน้ารายชื่อนักเรียน"
        >
          <span>
            หน้า {page + 1} จาก {pages}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            ก่อนหน้า
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            ถัดไป
          </button>
        </nav>
      )}
    </section>
  );
}
