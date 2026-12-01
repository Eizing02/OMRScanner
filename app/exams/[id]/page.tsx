import { ExamSummary } from "@/components/exams/exam-summary-card";
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const [{ id }, { view }] = await Promise.all([params, searchParams]);
  return <ExamSummary id={id} showRoster={view === "roster"} />;
}
