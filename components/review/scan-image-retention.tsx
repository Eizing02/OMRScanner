"use client";
import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { useWorkspace } from "@/components/layout/workspace-provider";
import { Modal, Notice } from "@/components/ui/primitives";
import type { ScanImageCleanupPreview } from "@/types/scan";

const reasonLabel = {
  unused: "ภาพอัปโหลดค้าง",
  expired: "พ้นระยะเก็บภาพ",
  resume: "ล้างภาพค้างไว้",
};
const number = new Intl.NumberFormat("th-TH", { maximumFractionDigits: 1 });
function sizeLabel(bytes: number) {
  return bytes >= 1_000_000
    ? `${number.format(bytes / 1_000_000)} MB`
    : `${number.format(bytes / 1000)} KB`;
}

export function ScanImageRetention() {
  const { mode, readOnly, request, notify } = useWorkspace();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ScanImageCleanupPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  if (mode !== "connected" || readOnly) return null;

  async function command<T>(
    method: "GET" | "PATCH" | "DELETE",
    body?: object,
  ): Promise<T> {
    const response = await request(
      method === "GET"
        ? "/api/scan-records?view=image_cleanup"
        : "/api/scan-records",
      {
        method,
        ...(body
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      },
      method !== "GET",
    );
    const result = await response.json();
    if (!response.ok)
      throw new Error(result.error?.messageTh ?? "จัดการภาพสแกนไม่สำเร็จ");
    return result.data as T;
  }

  async function refresh() {
    const data = await command<ScanImageCleanupPreview>("GET");
    setPreview(data);
    const eligible = new Set(data.items.map(({ uploadId }) => uploadId));
    setSelected((old) => old.filter((id) => eligible.has(id)));
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "จัดการภาพสแกนไม่สำเร็จ",
      );
    } finally {
      setBusy(false);
    }
  }

  async function hold(examId: string, keep: boolean) {
    await command("PATCH", { action: "hold_images", examId, keep });
    await refresh();
  }

  const groups = new Map<string, ScanImageCleanupPreview["items"]>();
  for (const item of preview?.items ?? []) {
    const key = `${item.kind}:${item.examId ?? ""}`;
    const members = groups.get(key) ?? [];
    members.push(item);
    groups.set(key, members);
  }
  const selection =
    preview?.items.filter((item) => selected.includes(item.uploadId)) ?? [];
  const selectedFiles = selection.reduce((sum, item) => sum + item.files, 0);
  const selectedBytes = selection.reduce((sum, item) => sum + item.bytes, 0);

  return (
    <section
      className="panel settings-section"
      aria-labelledby="scan-image-settings-title"
    >
      <div className="section-title">
        <h2 id="scan-image-settings-title">ภาพสแกน</h2>
        <button
          className="btn btn-secondary"
          ref={trigger}
          onClick={() => {
            setPreview(undefined);
            setSelected([]);
            setOpen(true);
            void run(refresh);
          }}
        >
          ตรวจรายการล้างภาพ
        </button>
      </div>
      <Modal
        open={open}
        onOpenChange={(value) => !busy && setOpen(value)}
        title="ล้างภาพสแกน"
        returnFocusRef={trigger}
        description="เลือกภาพที่ตรวจเสร็จเกิน 30 วัน หรืออัปโหลดค้างเกิน 7 วัน คะแนนและประวัติยังเปิดดูได้"
      >
        {error && <Notice tone="error">{error}</Notice>}
        {!preview && busy && <p role="status">กำลังตรวจรายการภาพ…</p>}
        {preview && (
          <>
            {groups.size ? (
              <div className="confirmation-list scan-image-cleanup-list">
                {[...groups.entries()].map(([key, members]) => {
                  const row = members[0];
                  const ids = members.map((item) => item.uploadId);
                  const files = members.reduce(
                    (sum, item) => sum + item.files,
                    0,
                  );
                  const bytes = members.reduce(
                    (sum, item) => sum + item.bytes,
                    0,
                  );
                  return (
                    <div className="scan-image-cleanup-row" key={key}>
                      <label className="confirmation-row">
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={ids.every((id) => selected.includes(id))}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelected((old) =>
                              checked
                                ? [...new Set([...old, ...ids])]
                                : old.filter((id) => !ids.includes(id)),
                            );
                          }}
                        />
                        <span>
                          <strong>{row.title}</strong>
                          <small>
                            {reasonLabel[row.kind]} · {files} ไฟล์ ·{" "}
                            {sizeLabel(bytes)}
                          </small>
                        </span>
                      </label>
                      {row.kind === "expired" && row.examId && (
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() =>
                            void run(() => hold(row.examId!, true))
                          }
                        >
                          เก็บภาพชุดนี้
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="muted">ไม่มีภาพที่ล้างได้ตอนนี้</p>
            )}
            {preview.heldExams.length > 0 && (
              <details className="scan-image-holds">
                <summary>
                  ชุดสอบที่เก็บภาพต่อ ({preview.heldExams.length})
                </summary>
                <ul>
                  {preview.heldExams.map((exam) => (
                    <li key={exam.examId}>
                      <span>{exam.title}</span>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => void run(() => hold(exam.examId, false))}
                      >
                        ใช้ระยะเก็บปกติ
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {selected.length > 0 && (
              <p aria-live="polite">
                เลือก {selectedFiles} ไฟล์ · {sizeLabel(selectedBytes)}
              </p>
            )}
          </>
        )}
        <div className="dialog-actions">
          <button
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            ปิด
          </button>
          {error && (
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => void run(refresh)}
            >
              ตรวจรายการอีกครั้ง
            </button>
          )}
          {preview && groups.size > 0 && (
            <button
              className="btn btn-danger"
              disabled={busy || !selected.length}
              onClick={() =>
                void run(async () => {
                  const result = await command<{ filesRemoved: number }>(
                    "DELETE",
                    {
                      action: "cleanup_images",
                      uploadIds: selected,
                    },
                  );
                  notify(
                    result.filesRemoved
                      ? `ล้างภาพแล้ว ${result.filesRemoved} ไฟล์`
                      : "ล้างภาพเสร็จแล้ว",
                  );
                  setSelected([]);
                  setPreview(undefined);
                  await refresh();
                })
              }
            >
              <Trash2 size={16} />{" "}
              {busy
                ? "กำลังทำรายการ…"
                : selected.length > 0 && selectedFiles === 0
                  ? "ทำรายการต่อ"
                  : "ยืนยันล้างภาพ"}
            </button>
          )}
        </div>
      </Modal>
    </section>
  );
}
