/** A missing room stays missing: ม.1 is never inferred to be ม.1/1. */
export function normalizeClassroom(value: string) {
  const text = value.normalize("NFC").trim().replace(/\s+/g, "");
  const match = /^(?:ม\.?|มัธยมศึกษาปีที่)([1-6])(?:\/0*([1-9][0-9]?))?$/.exec(
    text,
  );
  if (!match) return null;
  const grade_level = `ม.${match[1]}`;
  const room = match[2] ? Number(match[2]) : null;
  return {
    grade_level,
    room,
    classroom_name: room === null ? grade_level : `${grade_level}/${room}`,
  };
}

export function compareClassrooms(a: string, b: string) {
  const left = normalizeClassroom(a),
    right = normalizeClassroom(b);
  if (!left || !right) return a.localeCompare(b, "th", { numeric: true });
  return (
    Number(left.grade_level.slice(2)) - Number(right.grade_level.slice(2)) ||
    (left.room ?? 0) - (right.room ?? 0)
  );
}

const gradeOnlyPattern = /^ม\.[1-6]$/;
const gradedRoomPattern = /^(ม\.[1-6])\/[1-9][0-9]?$/;

export function isGradeLevelClassroom(value: string) {
  return gradeOnlyPattern.test(value.normalize("NFC").trim());
}

/** Matches SQL private.matches_exam_classroom(student_classroom, target). */
export function matchesExamClassroom(
  studentClassroom: string,
  examClassroom: string,
) {
  if (!studentClassroom || !examClassroom) return false;
  if (studentClassroom === examClassroom) return true;
  return (
    isGradeLevelClassroom(examClassroom) &&
    studentClassroom.startsWith(`${examClassroom}/`)
  );
}

export function formatExamClassroom(classroom: string) {
  return isGradeLevelClassroom(classroom)
    ? `${classroom} (ทุกห้อง)`
    : classroom;
}

export type ExamClassroomOption = {
  value: string;
  label: string;
  count: number;
  isGradeWide: boolean;
  roomCount: number;
};

/**
 * Builds selectable exam classroom targets from active roster classrooms.
 * Grades with 2+ rooms get a combined option (`value = "ม.4"`, `label = "ม.4 (ทุกห้อง)"`);
 * single-room grades (e.g. `ม.2/1`, `ม.6/1`) keep only the real room to avoid duplicates.
 */
export function buildExamClassroomOptions(
  classrooms: { name: string; count: number }[],
): ExamClassroomOption[] {
  const roomsByGrade = new Map<string, Set<string>>();
  for (const entry of classrooms) {
    const match = gradedRoomPattern.exec(entry.name);
    if (!match) continue;
    const rooms = roomsByGrade.get(match[1]) ?? new Set<string>();
    rooms.add(entry.name);
    roomsByGrade.set(match[1], rooms);
  }

  const options = new Map<string, ExamClassroomOption>();

  for (const [grade, rooms] of roomsByGrade.entries()) {
    if (rooms.size < 2) continue;
    const total = classrooms
      .filter((entry) => matchesExamClassroom(entry.name, grade))
      .reduce((sum, entry) => sum + entry.count, 0);
    options.set(grade, {
      value: grade,
      label: formatExamClassroom(grade),
      count: total,
      isGradeWide: true,
      roomCount: rooms.size,
    });
  }

  for (const entry of classrooms) {
    if (options.has(entry.name)) continue;
    options.set(entry.name, {
      value: entry.name,
      label: entry.name,
      count: entry.count,
      isGradeWide: false,
      roomCount: 1,
    });
  }

  return [...options.values()].sort((a, b) =>
    compareClassrooms(a.value, b.value),
  );
}
