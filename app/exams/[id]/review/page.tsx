import { ReviewCenter } from "@/components/review/review-answer-table";
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ item?: string | string[] }>;
}) {
  const [{ id }, { item }] = await Promise.all([params, searchParams]);
  const initialItemId = typeof item === "string" ? item : undefined;
  return (
    <ReviewCenter
      key={`${id}:${initialItemId ?? ""}`}
      examId={id}
      initialItemId={initialItemId}
    />
  );
}
