"use client";
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import {
  Image as ImageIcon,
  Search,
  History,
  Pencil,
  ScanLine,
  RefreshCw,
  Maximize2,
  Minimize2,
  Save,
  Trash2,
  Check,
  X,
  CircleHelp,
  ChevronDown,
} from "lucide-react";
import { useWorkspace } from "@/components/layout/workspace-provider";
import { matchesExamClassroom } from "@/lib/import/normalize-classroom";
import {
  Badge,
  EmptyState,
  Modal,
  Notice,
  PageHeading,
} from "@/components/ui/primitives";
import { WorkspaceTabs } from "@/components/ui/workspace-tabs";
import { thaiChoices, choices, type Choice } from "@/types/exam";
import { gradeExam, canVerify } from "@/lib/grading/grade-exam";
import { effectiveAnswers } from "@/lib/grading/recalculate";
import {
  defaultReviewReason,
  REVIEW_BATCH_LIMIT,
  type StoredReview,
  type LockedScanTemplate,
  type ConfirmationCandidate,
  type ReviewDraftInput,
  type ReviewDraftOutcome,
} from "@/types/scan";
import type { AnswerState } from "@/types/result";
import type { RecentReview } from "@/types/roster";
import { studentFullName } from "@/types/student";
import { useReviewDetail, useReviewPage } from "./use-review-data";
import { ScannedImageViewer } from "./scanned-image-viewer";
type RosterOption = {
  student_code: string;
  full_name: string;
  classroom_name: string;
  number: number | null;
};
type Media =
  | { status: "expired" | "cleaning" }
  | {
      status?: undefined;
      processed: string;
      template: Pick<LockedScanTemplate, "layout_json" | "omr_json">;
    };
type ReviewDraft = {
  requestId: string;
  revision: number;
  summary: RecentReview;
  corrections: Record<number, Choice | null>;
  identity?: Pick<RosterOption, "student_code" | "full_name" | "number">;
  confirm: boolean;
  queueOrder?: number;
};
const reviewIssues: Record<string, string> = {
  STALE_REVIEW: "ผลถูกแก้ไขจากที่อื่น เปิดผลล่าสุดก่อนนำฉบับร่างไปใช้",
  IDENTITY_REQUIRED: "ระบุนักเรียนก่อนยืนยันคะแนน",
  UNRESOLVED_ANSWERS: "ตรวจข้อที่อ่านไม่ชัดก่อนยืนยันคะแนน",
  DUPLICATE_SCAN: "มีผลสแกนของนักเรียนคนนี้ในชุดสอบแล้ว",
  STUDENT_NOT_IN_EXAM: "รหัสนี้ไม่อยู่ในรายชื่อของชุดสอบ",
  INVALID_CORRECTION: "พบคำตอบที่ไม่ตรงกับชุดสอบ",
  RESULT_LOCKED: "ผลนี้ยืนยันหรือนำออกจากคิวแล้ว",
  EXAM_NOT_FOUND: "ไม่พบชุดสอบนี้",
  EXAM_DELETING: "ชุดสอบนี้กำลังลบ",
  SCAN_NOT_FOUND: "ไม่พบใบนี้ในพื้นที่ทำงาน",
};
function isUnclear(state: AnswerState) {
  return state === "ambiguous" || state === "unreadable";
}
function watchWideReview(callback: () => void) {
  const query = window.matchMedia("(min-width: 1201px)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}
function wideReview() {
  return window.matchMedia("(min-width: 1201px)").matches;
}
const narrowReview = () => false;
export function ReviewCenter({
  examId,
  initialItemId,
}: { examId?: string; initialItemId?: string } = {}) {
  const {
    reviews,
    setReviews,
    students,
    getExamVersion,
    getLayout,
    mode,
    notify,
    request,
    readOnly,
    refreshReviews,
  } = useWorkspace();
  const [activeId, setActiveId] = useState<string | null>(
      initialItemId ?? null,
    ),
    [filter, setFilter] = useState("needs_review"),
    [query, setQuery] = useState("");
  const [pane, setPane] = useState("answers"),
    [showAll, setShowAll] = useState(true),
    [focusAnswers, setFocusAnswers] = useState(false),
    [highlight, setHighlight] = useState<number | undefined>(),
    [highlightId, setHighlightId] = useState(false),
    [zoom, setZoom] = useState(false),
    [showMarks, setShowMarks] = useState(true);
  const [dialog, setDialog] = useState<"identify" | "reject" | "blank" | null>(
    null,
  );
  const dialogTrigger = useRef<HTMLElement>(null);
  const [studentCode, setStudentCode] = useState(""),
    [rosterQuery, setRosterQuery] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [frozenRoster, setFrozenRoster] = useState<{
    key: string;
    students: RosterOption[];
  }>();
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({});
  const [issues, setIssues] = useState<
    Record<string, { name: string; reason: string }>
  >({});
  const [saveMessage, setSaveMessage] = useState("");
  const [history, setHistory] = useState(false);
  const [media, setMedia] = useState<{
    id: string;
    data?: Media;
    error?: string;
  }>();
  const [refreshImage, setRefreshImage] = useState(0);
  const [queuePage, setQueuePage] = useState(0);
  const [batchOpen, setBatchOpen] = useState(false);
  const [candidates, setCandidates] = useState<ConfirmationCandidate[]>([]);
  const [selectedScans, setSelectedScans] = useState<string[]>([]);
  const [batchMessage, setBatchMessage] = useState("");
  const wide = useSyncExternalStore(watchWideReview, wideReview, narrowReview);
  const imageVisible = wide ? !focusAnswers : pane === "image";
  const queueList = useRef<HTMLDivElement>(null);
  const answerList = useRef<HTMLDivElement>(null);
  const queueSequence = useRef(0);
  const remote = useReviewPage({
    view: "queue",
    examId,
    status: filter,
    query,
    page: queuePage,
    limit: 50,
  });
  const retired = useRef(new Set<string>());
  const demoItems = reviews.filter(
    (r) =>
      (!examId || r.examId === examId) &&
      r.status === filter &&
      `${r.studentCode} ${r.name}`.includes(query),
  );
  const items = mode === "connected" ? (remote.data?.items ?? []) : demoItems;
  const draftList = Object.entries(drafts);
  const queued = new Set(
    draftList
      .filter(([id, entry]) => entry.confirm && !issues[id])
      .map(([id]) => id),
  );
  const todoRows = items.filter((entry) => !queued.has(entry.id));
  const doneRows =
    filter === "needs_review"
      ? draftList
          .filter(([id]) => queued.has(id))
          .sort(([, a], [, b]) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0))
          .flatMap(([, entry]) => {
            const row = entry.summary;
            const name = entry.identity?.full_name ?? row.name;
            const studentCode = entry.identity?.student_code ?? row.studentCode;
            return (!examId || row.examId === examId) &&
              `${studentCode} ${name}`
                .toLowerCase()
                .includes(query.trim().toLowerCase())
              ? [{ ...row, name, studentCode, status: "needs_review" as const }]
              : [];
          })
      : [];
  const orderedRows = [...todoRows, ...doneRows];
  const draftCount = draftList.length;
  const correctionCount = draftList.reduce(
    (sum, [, draft]) => sum + Object.keys(draft.corrections).length,
    0,
  );
  const confirmationCount = draftList.filter(
    ([, draft]) => draft.confirm,
  ).length;
  useEffect(() => {
    if (!draftCount) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftCount]);
  async function previewConfirmation() {
    if (readOnly || busy || draftCount || !items.length) return;
    setBusy(true);
    setError("");
    setBatchMessage("");
    try {
      let rows: ConfirmationCandidate[];
      if (mode === "connected") {
        const response = await request(
          "/api/scan-records",
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "preview_confirm",
              items: items.slice(0, 50).map((r) => ({ scanId: r.id })),
            }),
          },
          true,
        );
        const body = await response.json();
        if (!response.ok)
          throw new Error(body.error?.messageTh ?? "โหลดรายการไม่สำเร็จ");
        rows = body.data;
      } else
        rows = demoItems.slice(0, 50).map((r) => {
          const version = getExamVersion(r.examId, r.examVersion);
          const ready = Boolean(
            r.status === "needs_review" &&
            r.studentCode &&
            version &&
            canVerify(
              effectiveAnswers(r),
              version.questionCount,
              version.choiceCount,
            ),
          );
          const score = version
            ? gradeExam(version, effectiveAnswers(r))
            : null;
          return {
            scanId: r.id,
            revision: 1,
            name: r.name,
            studentCode: r.studentCode,
            ready,
            reason: ready ? "พร้อมยืนยัน" : "ตรวจคำตอบหรือรหัสก่อน",
            score: score?.score ?? 0,
            maxScore: score?.maxScore ?? 0,
            blankCount: score?.blank ?? 0,
            multipleCount: score?.multiple ?? 0,
          };
        });
      setCandidates(rows);
      setSelectedScans(rows.filter((r) => r.ready).map((r) => r.scanId));
      setBatchOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "โหลดรายการไม่สำเร็จ");
    } finally {
      setBusy(false);
    }
  }
  async function confirmSelected() {
    if (readOnly || busy || !selectedScans.length) return;
    setBusy(true);
    setBatchMessage("");
    try {
      const selected = candidates.filter(
        (r) => r.ready && selectedScans.includes(r.scanId),
      );
      if (mode === "connected") {
        const response = await request(
          "/api/scan-records",
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "confirm_batch",
              items: selected.map(({ scanId, revision }) => ({
                scanId,
                revision,
              })),
            }),
          },
          true,
        );
        const body = await response.json();
        if (!response.ok)
          throw new Error(body.error?.messageTh ?? "ยืนยันไม่สำเร็จ");
        const outcomes = body.data as {
          scanId: string;
          confirmed: boolean;
          reason?: string;
        }[];
        const failed = outcomes.filter((r) => !r.confirmed);
        await refreshReviews();
        if (failed.length) {
          setSelectedScans([]);
          setCandidates((old) =>
            old.map((r) => ({
              ...r,
              ready: false,
              reason: failed.some((f) => f.scanId === r.scanId)
                ? "ข้อมูลเปลี่ยน กรุณาเปิดตรวจรายการนี้"
                : "ยืนยันแล้ว",
            })),
          );
          setBatchMessage(
            `ยืนยันแล้ว ${outcomes.length - failed.length} รายการ · ต้องตรวจใหม่ ${failed.length} รายการ`,
          );
          return;
        }
      } else
        setReviews(
          reviews.map((r) =>
            selectedScans.includes(r.id) ? { ...r, status: "verified" } : r,
          ),
        );
      notify(`ยืนยันคะแนนแล้ว ${selected.length} รายการ`);
      setBatchOpen(false);
      setSelectedScans([]);
    } catch (e) {
      setBatchMessage(
        e instanceof Error ? e.message : "ยืนยันไม่สำเร็จ กดลองใหม่",
      );
    } finally {
      setBusy(false);
    }
  }
  const chosenId =
    activeId &&
    (activeId === initialItemId || drafts[activeId] || issues[activeId])
      ? activeId
      : remote.loading && !activeId
        ? undefined
        : (orderedRows.find((r) => r.id === activeId) ?? orderedRows[0])?.id;
  const currentPosition = items.findIndex((r) => r.id === chosenId);
  const nextId =
    items.slice(currentPosition + 1).find((r) => !queued.has(r.id))?.id ??
    todoRows.find((r) => r.id !== chosenId)?.id;
  const detail = useReviewDetail(
    chosenId,
    filter === "needs_review" ? nextId : undefined,
    examId,
  );
  const detailError = detail?.error;
  const item =
    mode === "connected"
      ? detail?.data?.review
      : reviews.find(
          (r) => r.id === chosenId && (!examId || r.examId === examId),
        );
  const exam =
    mode === "connected"
      ? detail?.data?.version
      : item
        ? getExamVersion(item.examId, item.examVersion)
        : undefined;
  const itemId = item?.id;
  useEffect(() => {
    if (answerList.current) answerList.current.scrollTop = 0;
    const list = queueList.current;
    const active = list?.querySelector('[aria-current="true"]');
    if (!list || !active) return;
    const row = active.getBoundingClientRect(),
      bounds = list.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom)
      list.scrollTop += row.bottom - bounds.bottom;
  }, [chosenId, itemId]);
  const stored =
    mode === "connected" ? (item as StoredReview | undefined) : undefined;
  const draft = chosenId ? drafts[chosenId] : undefined;
  const issue = chosenId ? issues[chosenId] : undefined;
  const displayCode = draft?.identity?.student_code ?? item?.studentCode;
  const displayName = draft?.identity?.full_name ?? item?.name;
  const answers = item
    ? effectiveAnswers({
        ...item,
        corrections: { ...item.corrections, ...draft?.corrections },
      })
    : [];
  const grade = exam ? gradeExam(exam, answers) : null;
  const unresolved = answers.filter((a) => isUnclear(a.state));
  const visible = showAll
    ? answers
    : answers.filter(
        (a) =>
          isUnclear(a.state) || a.state === "multiple" || a.state === "blank",
      );
  useEffect(() => {
    if (
      !chosenId ||
      !imageVisible ||
      mode !== "connected" ||
      media?.id === chosenId
    )
      return;
    const controller = new AbortController();
    request(`/api/scan-records?media=${encodeURIComponent(chosenId)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok)
          throw new Error(body.error?.messageTh ?? "โหลดภาพไม่ได้");
        if (!controller.signal.aborted)
          setMedia({ id: chosenId, data: body.data });
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setMedia({
            id: chosenId,
            error: e instanceof Error ? e.message : "โหลดภาพไม่ได้",
          });
      });
    return () => controller.abort();
  }, [chosenId, imageVisible, media?.id, mode, request, refreshImage]);
  useEffect(() => {
    if (
      !chosenId ||
      !imageVisible ||
      media?.id !== chosenId ||
      !media.data ||
      Boolean(media.data.status) ||
      !stored?.originalPath ||
      readOnly ||
      retired.current.has(chosenId)
    )
      return;
    // Legacy cleanup can run while the retained evidence loads.
    retired.current.add(chosenId);
    const controller = new AbortController();
    request(
      "/api/scan-records",
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scanId: chosenId }),
        signal: controller.signal,
      },
      true,
    )
      .then((response) => {
        if (!response.ok) throw new Error();
      })
      .catch(() => {
        retired.current.delete(chosenId);
        if (!controller.signal.aborted)
          notify("ลบภาพต้นฉบับไม่สำเร็จ ภาพตรวจยังเปิดดูได้");
      });
    return () => controller.abort();
  }, [
    chosenId,
    imageVisible,
    media,
    notify,
    readOnly,
    request,
    stored?.originalPath,
  ]);
  const idDigits =
    stored?.idObservations?.length === 5
      ? [...stored.idObservations].sort((a, b) => a.digit - b.digit)
      : [];
  const partialCode = idDigits.map((d) =>
    d.state === "valid" && d.value !== null ? String(d.value) : null,
  );
  const rosterExamId = item?.examId;
  const rosterVersion = item?.examVersion;
  const rosterKey = `${rosterExamId ?? ""}:${rosterVersion ?? ""}`;
  const rosterLoading = mode === "connected" && frozenRoster?.key !== rosterKey;
  const examRoster =
    mode === "connected"
      ? rosterLoading
        ? []
        : (frozenRoster?.students ?? [])
      : dialog !== "identify"
        ? []
        : students
            .filter(
              (s) =>
                s.active !== false &&
                Boolean(exam) &&
                matchesExamClassroom(s.classroom_name, exam!.classroom),
            )
            .map((s) => ({
              student_code: s.student_code,
              full_name: s.full_name ?? studentFullName(s),
              classroom_name: s.classroom_name,
              number: s.number,
            }));
  useEffect(() => {
    if (dialog !== "identify" || mode !== "connected" || !rosterExamId) return;
    const controller = new AbortController();
    request(
      `/api/scan-records?${new URLSearchParams({
        view: "exam_roster",
        examId: rosterExamId,
        version: String(rosterVersion),
      })}`,
      { signal: controller.signal },
    )
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok)
          throw new Error(body.error?.messageTh ?? "โหลดรายชื่อไม่สำเร็จ");
        if (!controller.signal.aborted)
          setFrozenRoster({
            key: rosterKey,
            students: body.data.students ?? [],
          });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setFrozenRoster({ key: rosterKey, students: [] });
      });
    return () => controller.abort();
  }, [dialog, mode, request, rosterExamId, rosterKey, rosterVersion]);
  const confirmed = item?.status === "verified";
  const canEdit = Boolean(
    item?.status === "needs_review" && exam && !readOnly && !busy,
  );
  const canConfirm = Boolean(
    canEdit &&
    displayCode &&
    exam &&
    canVerify(answers, exam.questionCount, exam.choiceCount),
  );
  const staleDraft = Boolean(
    draft && stored && draft.revision !== stored.revision,
  );
  const currentMedia = media?.id === chosenId ? media : undefined;
  const currentPhoto =
    currentMedia?.data && !currentMedia.data.status
      ? currentMedia.data
      : undefined;

  function selectScan(id: string | null) {
    setActiveId(id);
    setHighlight(undefined);
    setHighlightId(false);
    setZoom(false);
    setError("");
  }
  function openScan(id: string) {
    selectScan(id);
    setFocusAnswers(false);
    setPane("image");
  }
  function openDialog(kind: NonNullable<typeof dialog>, trigger: HTMLElement) {
    dialogTrigger.current = trigger;
    setError("");
    setDialog(kind);
  }

  function changeDraft(
    change: Partial<
      Pick<ReviewDraft, "corrections" | "identity" | "confirm" | "revision">
    >,
  ) {
    if (!item || !canEdit) return;
    const requestId = crypto.randomUUID();
    const queueOrder = change.confirm ? ++queueSequence.current : undefined;
    setSaveMessage("");
    setError("");
    setDrafts((current) => {
      const previous = current[item.id] ?? {
        revision: stored?.revision ?? 1,
        summary: {
          id: item.id,
          examId: item.examId,
          name: item.name,
          studentCode: item.studentCode,
          classroom: item.classroom,
          reason: item.reason,
        },
        corrections: {},
        confirm: false,
      };
      const updated: ReviewDraft = {
        ...previous,
        ...change,
        requestId,
        ...(change.confirm === undefined ? {} : { queueOrder }),
      };
      const next = { ...current };
      if (
        Object.keys(updated.corrections).length ||
        updated.identity ||
        updated.confirm
      )
        next[item.id] = updated;
      else delete next[item.id];
      return next;
    });
  }

  function queueConfirmation(checked: boolean) {
    changeDraft({ confirm: checked });
    if (!checked || !canConfirm) return;
    if (nextId) selectScan(nextId);
    else if (
      mode === "connected" &&
      (queuePage + 1) * 50 < (remote.data?.total ?? 0)
    ) {
      setQueuePage(queuePage + 1);
      selectScan(null);
    }
  }

  function stageCorrections(
    changes: { question: number; choice: Choice | null }[],
  ) {
    if (!item || !canEdit) return;
    const baseline = effectiveAnswers(item);
    const corrections = { ...draft?.corrections };
    for (const change of changes) {
      const previous = baseline.find((a) => a.question === change.question);
      if (!previous) continue;
      if (
        previous.choice === change.choice &&
        previous.state === (change.choice === null ? "blank" : "valid")
      )
        delete corrections[change.question];
      else corrections[change.question] = change.choice;
    }
    changeDraft({ corrections });
  }

  function removeDraft(id: string) {
    setDrafts((state) => {
      const updated = { ...state };
      delete updated[id];
      return updated;
    });
    setIssues((state) => {
      const updated = { ...state };
      delete updated[id];
      return updated;
    });
  }

  async function reviewPatch<T>(body: object): Promise<T> {
    const response = await request(
      "/api/scan-records",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      true,
    );
    const parsed = await response.json();
    if (!response.ok)
      throw new Error(parsed.error?.messageTh ?? "บันทึกไม่สำเร็จ");
    return parsed.data as T;
  }

  async function saveDrafts() {
    if (readOnly || busy || !draftCount) return;
    setBusy(true);
    setError("");
    setSaveMessage("");
    const commands: ReviewDraftInput[] = draftList.map(([scanId, entry]) => ({
      scanId,
      revision: entry.revision,
      requestId: entry.requestId,
      studentCode: entry.identity?.student_code,
      corrections: Object.entries(entry.corrections).map(
        ([question, choice]) => ({ question: Number(question), choice }),
      ),
      confirm: entry.confirm,
    }));
    const outcomes: ReviewDraftOutcome[] = [];
    try {
      if (mode === "connected") {
        for (
          let start = 0;
          start < commands.length;
          start += REVIEW_BATCH_LIMIT
        )
          outcomes.push(
            ...(await reviewPatch<ReviewDraftOutcome[]>({
              action: "save_reviews",
              items: commands.slice(start, start + REVIEW_BATCH_LIMIT),
            })),
          );
      } else if (mode === "demo") {
        setReviews(
          reviews.map((row) => {
            const entry = drafts[row.id];
            if (!entry) return row;
            if (row.status !== "needs_review") {
              outcomes.push({
                scanId: row.id,
                saved: false,
                confirmed: false,
                reason: "RESULT_LOCKED",
              });
              return row;
            }
            if (
              entry.identity &&
              reviews.some(
                (other) =>
                  other.id !== row.id &&
                  other.examId === row.examId &&
                  other.studentCode === entry.identity?.student_code &&
                  other.status !== "voided",
              )
            ) {
              outcomes.push({
                scanId: row.id,
                saved: false,
                confirmed: false,
                reason: "DUPLICATE_SCAN",
              });
              return row;
            }
            const baseline = effectiveAnswers(row);
            const version = getExamVersion(row.examId, row.examVersion);
            const changes = Object.entries(entry.corrections).map(
              ([question, choice]) => ({
                question: Number(question),
                choice,
              }),
            );
            const updated = {
              ...row,
              studentCode: entry.identity?.student_code ?? row.studentCode,
              name: entry.identity?.full_name ?? row.name,
              number: entry.identity ? entry.identity.number : row.number,
              corrections: { ...row.corrections, ...entry.corrections },
              resolved: [
                ...new Set([
                  ...row.resolved,
                  ...changes.map((edit) => edit.question),
                ]),
              ],
              audit: [
                ...row.audit,
                ...changes.map((edit) => ({
                  at: new Date().toISOString(),
                  question: edit.question,
                  reason: defaultReviewReason("correct"),
                  before:
                    baseline.find((a) => a.question === edit.question)
                      ?.choice ?? null,
                  after: edit.choice,
                })),
              ],
            };
            const confirmationIssue = entry.confirm
              ? !updated.studentCode
                ? "IDENTITY_REQUIRED"
                : !version ||
                    !canVerify(
                      effectiveAnswers(updated),
                      version.questionCount,
                      version.choiceCount,
                    )
                  ? "UNRESOLVED_ANSWERS"
                  : undefined
              : undefined;
            const confirmed = entry.confirm && !confirmationIssue;
            outcomes.push({
              scanId: row.id,
              saved: Boolean(changes.length || entry.identity || confirmed),
              confirmed,
              reason: confirmationIssue,
            });
            return { ...updated, status: confirmed ? "verified" : row.status };
          }),
        );
      } else throw new Error("ยังไม่ได้เชื่อมต่อระบบ");
    } catch (e) {
      setError(e instanceof Error ? e.message : "บันทึกไม่สำเร็จ กดลองใหม่");
    } finally {
      if (outcomes.length) {
        setDrafts((current) => {
          const next = { ...current };
          for (const outcome of outcomes)
            if (outcome.saved) delete next[outcome.scanId];
          return next;
        });
        setIssues((current) => {
          const next = { ...current };
          for (const outcome of outcomes) {
            if (outcome.reason || !outcome.saved)
              next[outcome.scanId] = {
                name:
                  drafts[outcome.scanId]?.identity?.full_name ??
                  drafts[outcome.scanId]?.summary.name ??
                  "กระดาษคำตอบ",
                reason:
                  reviewIssues[outcome.reason ?? ""] ??
                  "ตรวจรายการนี้แล้วลองบันทึกใหม่",
              };
            else delete next[outcome.scanId];
          }
          return next;
        });
        const saved = outcomes.filter((outcome) => outcome.saved).length;
        const confirmed = outcomes.filter(
          (outcome) => outcome.confirmed,
        ).length;
        setSaveMessage(
          "บันทึกแล้ว " +
            saved +
            " ใบ" +
            (confirmed ? " · ยืนยันคะแนน " + confirmed + " ใบ" : ""),
        );
        if (mode === "connected") {
          try {
            await refreshReviews();
          } catch {
            setError("บันทึกเสร็จแล้ว แต่โหลดรายการล่าสุดไม่ได้ กดลองใหม่");
          }
        }
      }
      setBusy(false);
    }
  }

  async function applyDialog() {
    if (!item || !exam || !dialog || !canEdit) return;
    if (dialog === "identify") {
      const identity = examRoster.find(
        (entry) => entry.student_code === studentCode,
      );
      if (
        !identity &&
        (mode === "demo" || (!rosterLoading && examRoster.length))
      ) {
        setError("ไม่พบรหัสนักเรียนนี้ในรายชื่อของชุดสอบ");
        return;
      }
      changeDraft({
        identity:
          studentCode === item.studentCode
            ? undefined
            : {
                student_code: studentCode,
                full_name: identity?.full_name ?? "รอตรวจรหัส",
                number: identity?.number ?? null,
              },
      });
      setDialog(null);
      return;
    }
    if (dialog === "blank") {
      stageCorrections(
        answers.map(({ question }) => ({ question, choice: null })),
      );
      setDialog(null);
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (mode === "connected") {
        await reviewPatch({
          scanId: item.id,
          revision: stored?.revision,
          action: "reject",
        });
        void refreshReviews().catch(() =>
          setError("นำภาพออกจากคิวแล้ว แต่โหลดรายการล่าสุดไม่ได้ กดลองใหม่"),
        );
      } else
        setReviews(
          reviews.map((r) =>
            r.id === item.id ? { ...r, status: "voided" } : r,
          ),
        );
      removeDraft(item.id);
      setDialog(null);
      notify("นำภาพออกจากคิวตรวจแล้ว");
    } catch (e) {
      setError(e instanceof Error ? e.message : "นำภาพออกจากคิวไม่สำเร็จ");
    } finally {
      setBusy(false);
    }
  }

  function showImage(question?: number, idArea = false) {
    setHighlight(question);
    setHighlightId(idArea);
    setZoom(Boolean(question || idArea));
    setFocusAnswers(false);
    setPane("image");
  }
  return (
    <div
      className="task-workspace review-task"
      data-pane={pane}
      data-focus={focusAnswers ? "answers" : undefined}
    >
      <PageHeading
        title="ศูนย์ตรวจสอบ"
        actions={
          <>
            <button
              className="btn btn-secondary"
              disabled={
                readOnly ||
                busy ||
                draftCount > 0 ||
                filter !== "needs_review" ||
                !items.length ||
                remote.loading
              }
              onClick={() => void previewConfirmation()}
            >
              ยืนยันหลายรายการ
            </button>
            <Link
              href="/scan"
              className="btn btn-secondary review-scan-link"
              aria-label="สแกนเพิ่ม"
              title="สแกนเพิ่ม"
            >
              <ScanLine size={17} /> <span>สแกนเพิ่ม</span>
            </Link>
          </>
        }
      />
      <div className="review-context-bar">
        <label>
          <span className="sr-only">สถานะผลสแกน</span>
          <select
            aria-label="สถานะผลสแกน"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setActiveId(null);
              setQueuePage(0);
            }}
          >
            <option value="needs_review">
              รอตรวจสอบ (
              {mode === "connected"
                ? (remote.data?.counts.needs_review ?? 0)
                : reviews.filter((r) => r.status === "needs_review").length}
              )
            </option>
            <option value="verified">
              ยืนยันแล้ว (
              {mode === "connected"
                ? (remote.data?.counts.verified ?? 0)
                : reviews.filter((r) => r.status === "verified").length}
              )
            </option>
            <option value="voided">ปฏิเสธแล้ว</option>
          </select>
        </label>
        <label
          className="review-student-select"
          data-queued={Boolean(chosenId && queued.has(chosenId)) || undefined}
        >
          <span className="sr-only">เลือกกระดาษคำตอบ</span>
          <select
            aria-label="เลือกกระดาษคำตอบ"
            value={chosenId ?? ""}
            onChange={(e) => openScan(e.target.value)}
          >
            {chosenId && !orderedRows.some((r) => r.id === chosenId) && (
              <option value={chosenId}>{displayName ?? "กระดาษคำตอบ"}</option>
            )}
            {orderedRows.map((r) => (
              <option key={r.id} value={r.id}>
                {r.studentCode || "รอตรวจรหัส"} · {r.name}
                {queued.has(r.id) ? " · รอบันทึก" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      <WorkspaceTabs
        value={pane}
        onChange={(value) => {
          setPane(value);
          if (value !== "answers") setFocusAnswers(false);
        }}
        items={[
          { id: "queue", label: "รายการ" },
          { id: "image", label: "ภาพสแกน" },
          { id: "answers", label: "คำตอบและคะแนน" },
        ]}
      />
      {error && !dialog && <Notice tone="error">{error}</Notice>}
      {Object.keys(issues).length > 0 && (
        <details className="review-save-issues">
          <summary>ต้องตรวจอีก {Object.keys(issues).length} ใบ</summary>
          <ul>
            {Object.entries(issues).map(([id, entry]) => (
              <li key={id}>
                <button
                  className="text-button"
                  onClick={() => {
                    openScan(id);
                    setPane("answers");
                  }}
                >
                  {entry.name}
                </button>
                <span>{entry.reason}</span>
                {drafts[id] && (
                  <button
                    className="text-button"
                    onClick={() => removeDraft(id)}
                    disabled={busy}
                  >
                    ทิ้งฉบับร่าง
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(remote.error || detailError) && (
        <Notice tone="error">
          {remote.error || detailError}
          <button
            className="text-button"
            onClick={() =>
              void refreshReviews().catch((e) =>
                setError(e instanceof Error ? e.message : "โหลดไม่สำเร็จ"),
              )
            }
          >
            ลองใหม่
          </button>
        </Notice>
      )}
      {remote.loading && <Notice>กำลังโหลดรายการตรวจ…</Notice>}
      {(
        mode === "connected"
          ? remote.data && !Object.values(remote.data.counts).some(Boolean)
          : !reviews.length
      ) ? (
        <EmptyState
          title="ยังไม่มีผลสแกน"
          description="สแกนกระดาษคำตอบเพื่อเริ่มตรวจคะแนน"
        >
          <Link href="/scan" className="btn btn-primary">
            <ScanLine size={17} />
            สแกนกระดาษคำตอบ
          </Link>
        </EmptyState>
      ) : (
        <div className="review-workspace">
          <aside className="panel review-queue" data-work-pane="queue">
            <label className="search-input">
              <Search size={16} />
              <input
                placeholder="ชื่อหรือรหัสนักเรียน"
                aria-label="ค้นหารายการตรวจสอบ"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setQueuePage(0);
                  setActiveId(null);
                }}
              />
            </label>
            <div className="review-queue-list" ref={queueList}>
              {orderedRows.map((r, index) => (
                <Fragment key={r.id}>
                  {doneRows.length > 0 && index === todoRows.length && (
                    <h3 className="review-queued-heading">
                      รอบันทึก {doneRows.length} ใบ
                    </h3>
                  )}
                  <button
                    className={chosenId === r.id ? "active" : ""}
                    aria-current={chosenId === r.id ? "true" : undefined}
                    data-queued={queued.has(r.id) || undefined}
                    onClick={() => openScan(r.id)}
                  >
                    <div>
                      <strong>{r.name}</strong>
                      <span>
                        {r.studentCode || "รอตรวจรหัส"} · {r.classroom}
                      </span>
                      <small>
                        {queued.has(r.id) ? (
                          <>
                            <Check size={13} aria-hidden="true" /> รอบันทึก
                          </>
                        ) : drafts[r.id] && !issues[r.id] ? (
                          "มีการแก้ไข"
                        ) : r.status === "verified" ? (
                          "ยืนยันแล้ว"
                        ) : (
                          (issues[r.id]?.reason ?? r.reason)
                        )}
                      </small>
                    </div>
                  </button>
                </Fragment>
              ))}
            </div>
            {mode === "connected" && (
              <div className="roster-pagination">
                <span>
                  {remote.data?.total ?? 0} รายการ · หน้า {queuePage + 1}
                </span>
                <button
                  className="btn btn-secondary"
                  disabled={remote.loading || !queuePage}
                  onClick={() => {
                    setQueuePage((v) => v - 1);
                    setActiveId(null);
                  }}
                >
                  ก่อนหน้า
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={
                    remote.loading ||
                    (queuePage + 1) * 50 >= (remote.data?.total ?? 0)
                  }
                  onClick={() => {
                    setQueuePage((v) => v + 1);
                    setActiveId(null);
                  }}
                >
                  ถัดไป
                </button>
              </div>
            )}
          </aside>
          {item && exam ? (
            <>
              <section className="review-image-panel" data-work-pane="image">
                <div className="image-toolbar">
                  <strong>
                    {highlight
                      ? `ข้อ ${highlight}`
                      : highlightId
                        ? "รหัสนักเรียน"
                        : "ภาพกระดาษคำตอบ"}
                  </strong>
                  <div className="review-image-actions">
                    <button
                      className="icon-button"
                      aria-label={zoom ? "ดูทั้งใบ" : "ขยายภาพ"}
                      title={zoom ? "ดูทั้งใบ" : "ขยายภาพ"}
                      aria-pressed={zoom}
                      onClick={() => {
                        if (zoom) {
                          setHighlight(undefined);
                          setHighlightId(false);
                        }
                        setZoom(!zoom);
                      }}
                    >
                      {zoom ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                    </button>
                    {mode === "connected" &&
                      currentMedia?.data?.status !== "expired" && (
                        <button
                          className="icon-button"
                          aria-label="โหลดภาพใหม่"
                          title="โหลดภาพใหม่"
                          onClick={() => {
                            setMedia(undefined);
                            retired.current.delete(item.id);
                            setRefreshImage((v) => v + 1);
                          }}
                        >
                          <RefreshCw size={16} />
                        </button>
                      )}
                  </div>
                </div>
                {!currentMedia?.data?.status && (
                  <div className="review-legend">
                    <span className="review-mark-key">
                      <Check size={14} /> เฉลย
                    </span>
                    <span className="review-mark-wrong">
                      <X size={14} /> ฝนผิด
                    </span>
                    <span className="review-mark-check">
                      <CircleHelp size={14} /> ควรตรวจ
                    </span>
                    <button
                      className="text-button"
                      aria-pressed={showMarks}
                      onClick={() => setShowMarks(!showMarks)}
                    >
                      {showMarks ? "ซ่อนวงสี" : "แสดงวงสี"}
                    </button>
                  </div>
                )}
                <div className="review-paper-view">
                  {currentMedia?.error ? (
                    <Notice tone="error">{currentMedia.error}</Notice>
                  ) : currentMedia?.data?.status ? (
                    <EmptyState
                      title={
                        currentMedia.data.status === "expired"
                          ? "พ้นระยะเก็บภาพ"
                          : "กำลังล้างภาพ"
                      }
                      description="เปิดดูคำตอบและคะแนนได้จากตาราง"
                    >
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setPane("answers")}
                      >
                        ดูคำตอบและคะแนน
                      </button>
                    </EmptyState>
                  ) : mode === "demo" || currentPhoto ? (
                    <ScannedImageViewer
                      layout={
                        currentPhoto?.template.layout_json ?? getLayout(exam)
                      }
                      centers={
                        currentPhoto?.template.omr_json.centersMm.answers
                      }
                      source={currentPhoto?.processed}
                      rawAnswers={item.rawAnswers}
                      answerKey={exam.answerKey}
                      slot={stored?.slot ?? 0}
                      twoUp={stored?.paper === "a4"}
                      highlight={highlight}
                      highlightId={highlightId}
                      zoom={zoom}
                      marks={showMarks}
                      onError={() =>
                        setMedia({
                          id: item.id,
                          error: "ภาพหมดอายุหรือโหลดไม่สำเร็จ กดโหลดภาพใหม่",
                        })
                      }
                    />
                  ) : (
                    <div className="loading-state" role="status">
                      กำลังโหลดภาพ…
                    </div>
                  )}
                </div>
                {mode === "demo" && (
                  <small className="image-footer">ภาพสังเคราะห์</small>
                )}
              </section>
              <section className="panel review-detail" data-work-pane="answers">
                <div className="student-match">
                  <div>
                    <button
                      className="review-student-name"
                      onClick={() => showImage()}
                    >
                      {displayName} <ImageIcon size={15} aria-hidden="true" />
                    </button>
                    <p>
                      {displayCode || "ยังไม่ระบุนักเรียน"} · {item.classroom}
                    </p>
                  </div>
                  <Badge
                    tone={
                      confirmed
                        ? "green"
                        : item.status === "voided"
                          ? "red"
                          : draft
                            ? "blue"
                            : "amber"
                    }
                  >
                    {confirmed
                      ? "ยืนยันแล้ว"
                      : item.status === "voided"
                        ? "นำออกแล้ว"
                        : draft
                          ? "รอบันทึก"
                          : "รอยืนยัน"}
                  </Badge>
                  {Boolean(displayCode) &&
                    item.status === "needs_review" &&
                    !readOnly && (
                      <button
                        className="icon-button"
                        aria-label="แก้รหัสนักเรียน"
                        disabled={!canEdit}
                        onClick={(event) => {
                          setStudentCode(displayCode ?? "");
                          setRosterQuery("");
                          openDialog("identify", event.currentTarget);
                        }}
                      >
                        <Pencil size={16} />
                      </button>
                    )}
                  <button
                    className="icon-button"
                    aria-label={`ประวัติการแก้ไข (${item.audit.length})`}
                    onClick={() => setHistory(true)}
                  >
                    <History size={18} />
                  </button>
                </div>
                {!displayCode && (
                  <div className="id-diagnostic-card">
                    {idDigits.length === 5 && (
                      <div
                        className="id-digit-strip"
                        aria-label="ผลอ่านรหัสนักเรียนทีละหลัก"
                      >
                        <span className="id-digit-label">อ่านรหัสได้:</span>
                        {idDigits.map((d) => {
                          const ok = d.state === "valid" && d.value !== null;
                          const hint = {
                            valid: `หลัก ${d.digit + 1}: ${d.value}`,
                            blank: `หลัก ${d.digit + 1}: ไม่พบวงฝน`,
                            multiple: `หลัก ${d.digit + 1}: ฝนหลายวง`,
                            ambiguous: `หลัก ${d.digit + 1}: ไม่ชัด`,
                            unreadable: `หลัก ${d.digit + 1}: อ่านไม่ได้`,
                          }[d.state];
                          return (
                            <span
                              key={d.digit}
                              className={`id-digit-pill ${ok ? "ok" : "miss"}`}
                              title={hint}
                            >
                              {ok ? d.value : d.state === "blank" ? "—" : "?"}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    <div className="id-diagnostic-actions">
                      <button
                        className="btn btn-secondary"
                        disabled={!canEdit}
                        onClick={(event) => {
                          setStudentCode("");
                          setRosterQuery("");
                          openDialog("identify", event.currentTarget);
                        }}
                      >
                        ระบุนักเรียน
                      </button>
                      <button
                        className="btn btn-ghost"
                        onClick={() => showImage(undefined, true)}
                      >
                        ดูตำแหน่งรหัส
                      </button>
                    </div>
                  </div>
                )}
                <div className="answer-filter">
                  <h2>คำตอบ</h2>
                  <div>
                    <button
                      className="btn btn-ghost review-filter-control"
                      aria-pressed={!showAll}
                      onClick={() => setShowAll(!showAll)}
                    >
                      เฉพาะที่ควรตรวจ
                    </button>
                    {item.status === "needs_review" && !readOnly && (
                      <details className="review-blank-menu">
                        <summary className="btn btn-ghost review-filter-control">
                          ไม่ตอบ <ChevronDown size={15} />
                        </summary>
                        <div className="review-blank-options">
                          {unresolved.length > 0 && (
                            <button
                              className="btn btn-ghost"
                              disabled={!canEdit}
                              onClick={(event) => {
                                const menu =
                                  event.currentTarget.closest("details");
                                menu?.removeAttribute("open");
                                menu?.querySelector("summary")?.focus();
                                stageCorrections(
                                  unresolved.map(({ question }) => ({
                                    question,
                                    choice: null,
                                  })),
                                );
                              }}
                            >
                              ตั้งข้อไม่ชัดเป็นไม่ตอบ
                            </button>
                          )}
                          <button
                            className="btn btn-ghost"
                            disabled={
                              !canEdit ||
                              answers.every((a) => a.state === "blank")
                            }
                            onClick={(event) => {
                              const menu =
                                event.currentTarget.closest("details");
                              menu?.removeAttribute("open");
                              openDialog(
                                "blank",
                                menu?.querySelector("summary") ??
                                  event.currentTarget,
                              );
                            }}
                          >
                            ทั้งใบไม่ตอบ
                          </button>
                        </div>
                      </details>
                    )}
                    <button
                      className="icon-button expand-answers"
                      aria-label={
                        focusAnswers ? "ย่อรายการคำตอบ" : "ขยายรายการคำตอบ"
                      }
                      aria-pressed={focusAnswers}
                      onClick={() => {
                        setFocusAnswers(!focusAnswers);
                        setPane("answers");
                      }}
                    >
                      {focusAnswers ? (
                        <Minimize2 size={18} />
                      ) : (
                        <Maximize2 size={18} />
                      )}
                    </button>
                  </div>
                </div>
                {issue && (
                  <Notice tone="error">
                    {issue.reason}
                    {staleDraft && canEdit && stored && (
                      <button
                        className="text-button"
                        onClick={() =>
                          changeDraft({ revision: stored.revision })
                        }
                      >
                        ใช้ฉบับร่างกับผลล่าสุด
                      </button>
                    )}
                  </Notice>
                )}
                <div
                  className="answer-review-scroll"
                  ref={answerList}
                  role="region"
                  aria-label="รายการคำตอบ"
                  tabIndex={0}
                >
                  <table className="data-table answer-review-table">
                    <thead>
                      <tr>
                        <th scope="col">ข้อ</th>
                        <th scope="col">คำตอบ</th>
                        <th scope="col">เฉลย</th>
                        <th scope="col">สถานะ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((a) => {
                        const key = exam.answerKey.find(
                          (k) => k.question === a.question,
                        )?.correct;
                        const pending =
                          draft?.corrections[a.question] !== undefined;
                        const flagged =
                          isUnclear(a.state) || a.state === "multiple";
                        const tone = flagged
                          ? "amber"
                          : a.state === "blank"
                            ? "neutral"
                            : a.choice === key
                              ? "green"
                              : "red";
                        const label =
                          a.state === "valid"
                            ? a.choice === key
                              ? "ถูก"
                              : "ผิด"
                            : {
                                blank: "ไม่ตอบ",
                                multiple: "หลายวง",
                                ambiguous: "ไม่ชัด",
                                unreadable: "อ่านไม่ได้",
                              }[a.state];
                        return (
                          <tr
                            key={a.question}
                            className={flagged ? "uncertain-row" : ""}
                            data-draft={pending || undefined}
                          >
                            <td>
                              <button
                                className="question-link"
                                onClick={() => showImage(a.question)}
                                aria-label={`ดูภาพข้อ ${a.question}`}
                              >
                                {a.question}
                              </button>
                            </td>
                            <td>
                              {item.status === "needs_review" && !readOnly ? (
                                <div
                                  className="inline-choice-buttons"
                                  role="group"
                                  aria-label={`เลือกคำตอบข้อ ${a.question}`}
                                >
                                  {choices
                                    .slice(0, exam.choiceCount)
                                    .map((c, i) => {
                                      const selected =
                                        a.state === "valid" && a.choice === c;
                                      return (
                                        <button
                                          key={c}
                                          type="button"
                                          className={selected ? "selected" : ""}
                                          aria-pressed={selected}
                                          disabled={!canEdit}
                                          onClick={() =>
                                            stageCorrections([
                                              {
                                                question: a.question,
                                                choice: c,
                                              },
                                            ])
                                          }
                                        >
                                          {thaiChoices[i]}
                                        </button>
                                      );
                                    })}
                                  <button
                                    type="button"
                                    className={
                                      a.state === "blank" ? "selected" : ""
                                    }
                                    aria-pressed={a.state === "blank"}
                                    aria-label={`ไม่ตอบ ข้อ ${a.question}`}
                                    title="ไม่ตอบ"
                                    disabled={!canEdit}
                                    onClick={() =>
                                      stageCorrections([
                                        { question: a.question, choice: null },
                                      ])
                                    }
                                  >
                                    —
                                  </button>
                                </div>
                              ) : a.choice ? (
                                thaiChoices[choices.indexOf(a.choice)]
                              ) : (
                                "—"
                              )}
                            </td>
                            <td className="review-answer-key">
                              {key && thaiChoices[choices.indexOf(key)]}
                            </td>
                            <td>
                              <Badge tone={tone}>{label}</Badge>
                              {pending && (
                                <small className="review-row-draft">
                                  รอบันทึก
                                </small>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {!visible.length && (
                    <div className="compact-empty">
                      ไม่มีคำตอบที่ต้องตรวจเพิ่มเติม
                    </div>
                  )}
                </div>
                {item.status === "needs_review" && !readOnly && (
                  <div className="review-decision">
                    <label>
                      <input
                        type="checkbox"
                        checked={draft?.confirm ?? false}
                        disabled={!canEdit || (!canConfirm && !draft?.confirm)}
                        onChange={(event) =>
                          queueConfirmation(event.target.checked)
                        }
                      />
                      ยืนยันคะแนนเมื่อบันทึก
                    </label>
                    {draft && (
                      <button
                        className="text-button"
                        onClick={() => removeDraft(item.id)}
                        disabled={busy}
                      >
                        ทิ้งฉบับร่าง
                      </button>
                    )}
                    <button
                      className="icon-button review-remove-scan"
                      type="button"
                      aria-label="ลบรูป"
                      title="ลบรูปออกจากคิวตรวจ"
                      disabled={!canEdit}
                      onClick={(event) =>
                        openDialog("reject", event.currentTarget)
                      }
                    >
                      <Trash2 size={17} />
                    </button>
                  </div>
                )}
              </section>
            </>
          ) : chosenId && !detailError ? (
            <div className="loading-state" role="status">
              กำลังโหลดคำตอบ…
            </div>
          ) : (
            <EmptyState
              title="ไม่มีรายการในสถานะนี้"
              description="เปลี่ยนตัวกรองหรือคำค้นหา"
            />
          )}
        </div>
      )}
      {(draftCount > 0 || item || saveMessage) && (
        <footer className="workspace-actionbar review-save-bar">
          <div className="review-save-summary" aria-live="polite">
            {saveMessage && <span>{saveMessage}</span>}
            {draftCount > 0 && (
              <strong>
                รอบันทึก {draftCount} ใบ
                {correctionCount ? ` · ${correctionCount} ข้อ` : ""}
                {confirmationCount ? ` · ยืนยัน ${confirmationCount} ใบ` : ""}
              </strong>
            )}
            {grade && !saveMessage && (
              <span>
                {grade.score} / {grade.maxScore} คะแนน
                {unresolved.length ? ` · ตรวจอีก ${unresolved.length} ข้อ` : ""}
              </span>
            )}
          </div>
          {!readOnly && (filter === "needs_review" || draftCount > 0) && (
            <button
              className="btn btn-primary"
              disabled={busy || !draftCount}
              onClick={() => void saveDrafts()}
            >
              <Save size={16} />
              {busy && draftCount ? "กำลังบันทึก…" : "บันทึกการแก้ไข"}
            </button>
          )}
        </footer>
      )}
      <Modal
        open={dialog !== null}
        onOpenChange={(open) => !open && !busy && setDialog(null)}
        returnFocusRef={dialogTrigger}
        title={
          dialog === "identify"
            ? "ระบุนักเรียน"
            : dialog === "blank"
              ? "ตั้งทั้งใบเป็นไม่ตอบ"
              : "ลบรูปออกจากคิวตรวจ"
        }
        description={
          dialog === "blank"
            ? "ทุกข้อในใบนี้จะได้ 0 คะแนนเมื่อบันทึกการแก้ไข"
            : dialog === "reject"
              ? `ยืนยันนำภาพของ ${displayName ?? "รายการนี้"} ออกจากคิวตรวจ`
              : undefined
        }
      >
        {dialog === "identify" && (
          <div className="identify-picker">
            <label>
              รหัสนักเรียน 5 หลัก
              <input
                value={studentCode}
                inputMode="numeric"
                maxLength={5}
                placeholder="พิมพ์รหัส 5 หลัก หรือเลือกจากรายชื่อด้านล่าง"
                onChange={(e) =>
                  setStudentCode(e.target.value.replace(/\D/g, ""))
                }
              />
            </label>
            <label>
              ค้นหารายชื่อในห้องสอบ
              <input
                value={rosterQuery}
                placeholder="พิมพ์ชื่อ นามสกุล เลขที่ หรือรหัส"
                onChange={(e) => setRosterQuery(e.target.value)}
              />
            </label>
            <div className="identify-roster-list">
              {rosterLoading ? (
                <p className="muted">กำลังโหลดรายชื่อนักเรียน…</p>
              ) : (
                examRoster
                  .filter((s) => {
                    const q = rosterQuery.trim().toLowerCase();
                    if (!q) return true;
                    return `${s.student_code} ${s.full_name} ${s.number ?? ""}`
                      .toLowerCase()
                      .includes(q);
                  })
                  .sort((a, b) => {
                    const scoreMatch = (code: string) =>
                      partialCode.reduce(
                        (sum, d, idx) => sum + (d && code[idx] === d ? 1 : 0),
                        0,
                      );
                    return (
                      scoreMatch(b.student_code) - scoreMatch(a.student_code) ||
                      a.student_code.localeCompare(b.student_code)
                    );
                  })
                  .slice(0, 40)
                  .map((s) => (
                    <button
                      key={s.student_code}
                      type="button"
                      className={
                        studentCode === s.student_code
                          ? "identify-roster-row selected"
                          : "identify-roster-row"
                      }
                      onClick={() => setStudentCode(s.student_code)}
                    >
                      <strong>{s.student_code}</strong>
                      <span>{s.full_name}</span>
                      {s.number != null && <small>เลขที่ {s.number}</small>}
                    </button>
                  ))
              )}
              {!rosterLoading && !examRoster.length && (
                <p className="muted">ไม่พบรายชื่อในห้องสอบนี้</p>
              )}
            </div>
          </div>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        <div className="dialog-actions">
          <button
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => setDialog(null)}
          >
            ยกเลิก
          </button>
          <button
            className={
              dialog === "reject" ? "btn btn-danger" : "btn btn-primary"
            }
            disabled={
              busy ||
              readOnly ||
              (dialog === "identify" &&
                (studentCode.length !== 5 || rosterLoading))
            }
            onClick={() => void applyDialog()}
          >
            {busy
              ? "กำลังดำเนินการ…"
              : dialog === "identify"
                ? "เลือกนักเรียน"
                : dialog === "blank"
                  ? "ตั้งเป็นไม่ตอบ"
                  : "ยืนยันลบรูป"}
          </button>
        </div>
      </Modal>
      <Modal
        open={batchOpen}
        onOpenChange={(open) => {
          if (!busy) setBatchOpen(open);
        }}
        title="ยืนยันคะแนนที่เลือก"
        description="เฉพาะรายการในหน้าปัจจุบันที่ตรวจครบแล้ว"
      >
        <label className="confirmation-select-all">
          <input
            type="checkbox"
            checked={
              candidates.some((r) => r.ready) &&
              candidates
                .filter((r) => r.ready)
                .every((r) => selectedScans.includes(r.scanId))
            }
            disabled={busy || !candidates.some((r) => r.ready)}
            onChange={(e) =>
              setSelectedScans(
                e.target.checked
                  ? candidates.filter((r) => r.ready).map((r) => r.scanId)
                  : [],
              )
            }
          />
          เลือกที่พร้อมทั้งหมด
        </label>
        <div className="confirmation-list">
          {candidates.map((r) => (
            <label key={r.scanId} className="confirmation-row">
              <input
                type="checkbox"
                aria-label={`ยืนยัน ${r.studentCode} ${r.name}`}
                disabled={busy || !r.ready}
                checked={selectedScans.includes(r.scanId)}
                onChange={(e) =>
                  setSelectedScans((old) =>
                    e.target.checked
                      ? [...old, r.scanId]
                      : old.filter((id) => id !== r.scanId),
                  )
                }
              />
              <span>
                <strong>
                  {r.studentCode || "รอตรวจรหัส"} · {r.name}
                </strong>
                <small>{r.reason}</small>
                <small>
                  {r.score} / {r.maxScore} คะแนน
                  {r.blankCount > 0 ? ` · ไม่ตอบ ${r.blankCount}` : ""}
                  {r.multipleCount > 0 ? ` · ฝนหลายวง ${r.multipleCount}` : ""}
                </small>
              </span>
            </label>
          ))}
        </div>
        {batchMessage && <Notice>{batchMessage}</Notice>}
        <div className="dialog-actions">
          <button
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => setBatchOpen(false)}
          >
            ปิด
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || readOnly || !selectedScans.length}
            onClick={() => void confirmSelected()}
          >
            {busy ? "กำลังยืนยัน…" : `ยืนยัน ${selectedScans.length} รายการ`}
          </button>
        </div>
      </Modal>
      <Modal open={history} onOpenChange={setHistory} title="ประวัติการแก้ไข">
        {item?.audit.length ? (
          item.audit.map((a, i) => (
            <div className="audit-entry" key={i}>
              <strong>
                ข้อ {a.question} · {a.before ?? "ไม่ตอบ"} →{" "}
                {a.after ?? "ไม่ตอบ"}
              </strong>
              <p>{a.reason}</p>
              <small>{new Date(a.at).toLocaleString("th-TH")}</small>
            </div>
          ))
        ) : (
          <p>ยังไม่มีการแก้ไข</p>
        )}
      </Modal>
    </div>
  );
}
