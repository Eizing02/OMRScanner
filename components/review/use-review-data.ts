"use client";
import { useEffect, useRef, useState } from "react";
import { useWorkspace } from "@/components/layout/workspace-provider";
import type { Exam } from "@/types/exam";
import type { ReviewPage } from "@/types/roster";
import type { StoredReview } from "@/types/scan";

type LoadedDetail = {
  key: string;
  data?: { review: StoredReview; version: Exam };
  error?: string;
};

export function useReviewDetail(
  selectedId: string | undefined,
  nextId: string | undefined,
  examId?: string,
) {
  const { mode, request, reviewRevision } = useWorkspace();
  const [cache, setCache] = useState<LoadedDetail[]>([]);
  const pending = useRef(new Map<string, AbortController>());
  const revisionKey = `${reviewRevision}:${examId ?? ""}`;
  const selectedKey = `${revisionKey}:${selectedId ?? ""}`;
  const selected = cache.find((entry) => entry.key === selectedKey);
  useEffect(() => {
    const requests = pending.current;
    return () => {
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, [request]);
  useEffect(() => {
    // One lightweight read ahead, after the active sheet is available.
    const wanted =
      mode === "connected" && selectedId
        ? [selectedId, ...(nextId && selected?.data ? [nextId] : [])]
        : [];
    const activeKeys = new Set(wanted.map((id) => `${revisionKey}:${id}`));
    const requests = pending.current;
    for (const [key, controller] of requests) {
      if (activeKeys.has(key)) continue;
      controller.abort();
      requests.delete(key);
    }
    for (const id of wanted) {
      const key = `${revisionKey}:${id}`;
      if (cache.some((entry) => entry.key === key) || requests.has(key))
        continue;
      const controller = new AbortController();
      requests.set(key, controller);
      const params = new URLSearchParams({ view: "detail", id });
      if (examId) params.set("examId", examId);
      request(`/api/scan-records?${params}`, {
        signal: controller.signal,
      })
        .then(async (response) => {
          const body = await response.json();
          if (!response.ok)
            throw new Error(body.error?.messageTh ?? "โหลดคำตอบไม่สำเร็จ");
          if (examId && body.data?.review?.examId !== examId)
            throw new Error("ไม่พบใบตรวจที่เลือกในชุดสอบนี้");
          if (!controller.signal.aborted)
            setCache((old) => [
              ...old.filter((entry) => entry.key !== key).slice(-2),
              { key, data: body.data },
            ]);
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            setCache((old) => [
              ...old.filter((entry) => entry.key !== key).slice(-2),
              {
                key,
                error:
                  error instanceof Error ? error.message : "โหลดคำตอบไม่สำเร็จ",
              },
            ]);
        })
        .finally(() => {
          if (requests.get(key) === controller) requests.delete(key);
        });
    }
  }, [
    cache,
    examId,
    mode,
    nextId,
    request,
    revisionKey,
    selected?.data,
    selectedId,
  ]);
  return selected;
}

export function useReviewPage<T = ReviewPage>(input: {
  view: "queue" | "results" | "exam_progress";
  examId?: string;
  status: string;
  query?: string;
  page: number;
  limit?: number;
}) {
  const { mode, request, reviewRevision } = useWorkspace();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify({
    ...input,
    revision: `${reviewRevision}:${attempt}`,
  });
  const [state, setState] = useState<{
    key: string;
    data: T | null;
    error: string;
  }>({ key: "", data: null, error: "" });
  useEffect(() => {
    if (mode !== "connected" || (input.view !== "queue" && !input.examId))
      return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(
      () => {
        const params = new URLSearchParams();
        for (const [name, value] of Object.entries(JSON.parse(key)))
          if (value !== undefined && name !== "revision")
            params.set(name, String(value));
        request(`/api/scan-records?${params}`, { signal: controller.signal })
          .then(async (r) => {
            const body = await r.json();
            if (!r.ok)
              throw new Error(body.error?.messageTh ?? "โหลดรายการไม่สำเร็จ");
            if (active) setState({ key, data: body.data, error: "" });
          })
          .catch((e) => {
            if (active && !controller.signal.aborted)
              setState({
                key,
                data: null,
                error: e instanceof Error ? e.message : "โหลดรายการไม่สำเร็จ",
              });
          });
      },
      input.query ? 180 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, mode, request, input.view, input.examId, input.query]);
  return {
    data: state.key === key ? state.data : null,
    error: state.key === key ? state.error : "",
    loading: mode === "connected" && state.key !== key,
    retry: () => setAttempt((value) => value + 1),
  };
}
