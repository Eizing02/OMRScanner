import { useEffect, useMemo, useState } from "react";
import { SheetContent } from "@/components/omr/omr-sheet-preview";
import {
  answerBubbles,
  resolveGeometry,
  type SheetLayout,
} from "@/lib/omr/generate-template";
import { alignEvidenceBubbles, evidenceLeaf } from "@/lib/omr/scan-evidence";
import { choices, type Exam } from "@/types/exam";
import type { Observation } from "@/types/result";

type EvidenceFrame = {
  source: string;
  layout: SheetLayout;
  bubbles: ReturnType<typeof answerBubbles>;
  slot: number;
  split: boolean;
  display: string;
  width: number;
  height: number;
  alignment?: ReturnType<typeof alignEvidenceBubbles>;
};

function useEvidenceFrame(
  source: string | undefined,
  layout: SheetLayout,
  geometry: ReturnType<typeof resolveGeometry>,
  bubbles: ReturnType<typeof answerBubbles>,
  slot: number,
  split: boolean,
) {
  const [frame, setFrame] = useState<EvidenceFrame>();
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    const { signal } = controller;
    let blobUrl: string | undefined;
    async function readImage(url: string) {
      try {
        // Display the same bytes that we calibrate. A zoom never downloads or
        // reads the pixels again. The signed URL already carries its own access.
        const response = await fetch(url, { signal, credentials: "omit" });
        if (!response.ok) throw new Error("EVIDENCE_UNAVAILABLE");
        const bytes = await response.blob();
        if (signal.aborted) return;
        blobUrl = URL.createObjectURL(bytes);
        const photo = new Image();
        photo.src = blobUrl;
        await photo.decode();
        if (signal.aborted) return;
        const width = photo.naturalWidth;
        const height = photo.naturalHeight;
        const leaf = evidenceLeaf(width, slot, split);
        let alignment: EvidenceFrame["alignment"];
        try {
          const canvas = document.createElement("canvas");
          canvas.width = leaf.width;
          canvas.height = height;
          try {
            const context = canvas.getContext("2d", {
              willReadFrequently: true,
            });
            if (context) {
              context.drawImage(
                photo,
                leaf.left,
                0,
                leaf.width,
                height,
                0,
                0,
                leaf.width,
                height,
              );
              alignment = alignEvidenceBubbles(
                context.getImageData(0, 0, leaf.width, height),
                geometry,
                bubbles,
                leaf.left,
              );
            }
          } finally {
            canvas.width = canvas.height = 0;
          }
        } catch {
          // The photograph still works when its alignment cannot be measured.
        }
        setFrame({
          source: url,
          layout,
          bubbles,
          slot,
          split,
          display: blobUrl,
          width,
          height,
          alignment,
        });
      } catch {
        if (!signal.aborted)
          setFrame({
            source: url,
            layout,
            bubbles,
            slot,
            split,
            display: url,
            width: 0,
            height: 0,
          });
      }
    }
    void readImage(source);
    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [bubbles, geometry, layout, slot, source, split]);
  return frame &&
    frame.source === source &&
    frame.layout === layout &&
    frame.bubbles === bubbles &&
    frame.slot === slot &&
    frame.split === split
    ? frame
    : undefined;
}

export function ScannedImageViewer({
  layout,
  centers,
  source,
  rawAnswers,
  answerKey,
  slot,
  twoUp,
  highlight,
  highlightId,
  zoom,
  marks,
  onError,
}: {
  layout: SheetLayout;
  centers?: ReturnType<typeof answerBubbles>;
  source?: string;
  rawAnswers: (Observation & { fills?: number[] })[];
  answerKey: Exam["answerKey"];
  slot: number;
  twoUp: boolean;
  highlight?: number;
  highlightId: boolean;
  zoom: boolean;
  marks: boolean;
  onError?: () => void;
}) {
  const geometry = useMemo(() => resolveGeometry(layout), [layout]);
  const bubbles = useMemo(
    () => centers ?? answerBubbles(layout, geometry),
    [centers, geometry, layout],
  );
  const {
    sheetWidth,
    sheetHeight,
    paperWidth,
    idStart,
    idStepX,
    idStepY,
    bubbleRadius,
  } = geometry;
  const split = twoUp && geometry.sheetsPerPage === 2;
  const frame = useEvidenceFrame(
    source,
    layout,
    geometry,
    bubbles,
    slot,
    split,
  );
  if (source && !frame)
    return (
      <div className="loading-state" role="status">
        กำลังโหลดภาพ…
      </div>
    );

  const width = frame?.width || (split ? paperWidth : sheetWidth);
  const height = frame?.height || sheetHeight;
  const leaf = frame?.width
    ? evidenceLeaf(width, slot, split)
    : { left: split && slot === 1 ? sheetWidth : 0, width: sheetWidth };
  // Nominal geometry is sufficient to navigate a photo without calibrated rings.
  const locate =
    frame?.alignment?.pointAt ??
    ((x: number, y: number) => ({
      x: leaf.left + (x * leaf.width) / sheetWidth,
      y: (y * height) / sheetHeight,
    }));
  const raw = new Map(rawAnswers.map((answer) => [answer.question, answer]));
  const keyByQuestion = new Map(
    answerKey.map((key) => [key.question, choices.indexOf(key.correct)]),
  );
  const region = highlight
    ? bubbles.filter((bubble) => bubble.question === highlight)
    : bubbles;
  const idBox = {
    x: idStart.x - bubbleRadius - 2,
    y: idStart.y - bubbleRadius - 2,
    right: idStart.x + 4 * idStepX + bubbleRadius + 2,
    bottom: idStart.y + 9 * idStepY + bubbleRadius + 2,
  };
  const focusBox = highlightId
    ? idBox
    : region.length
      ? {
          x: Math.min(...region.map((bubble) => bubble.x)) - 11,
          y: Math.min(...region.map((bubble) => bubble.y)) - 9,
          right: Math.max(...region.map((bubble) => bubble.x)) + 9,
          bottom: Math.max(...region.map((bubble) => bubble.y)) + 9,
        }
      : undefined;
  const focus = focusBox && [
    locate(focusBox.x, focusBox.y),
    locate(focusBox.right, focusBox.y),
    locate(focusBox.x, focusBox.bottom),
    locate(focusBox.right, focusBox.bottom),
  ];
  const left =
    zoom && focus
      ? Math.max(leaf.left, Math.min(...focus.map((point) => point.x)))
      : leaf.left;
  const top =
    zoom && focus ? Math.max(0, Math.min(...focus.map((point) => point.y))) : 0;
  const right =
    zoom && focus
      ? Math.min(
          leaf.left + leaf.width,
          Math.max(...focus.map((point) => point.x)),
        )
      : leaf.left + leaf.width;
  const bottom =
    zoom && focus
      ? Math.min(height, Math.max(...focus.map((point) => point.y)))
      : height;
  const label = highlightId
    ? "ตำแหน่งรหัสนักเรียน"
    : highlight
      ? `ตำแหน่งคำตอบข้อ ${highlight}`
      : "ภาพที่ใช้ตรวจคำตอบ";
  const positionedCount = frame?.alignment?.rings.size ?? 0;

  return (
    <div className="scan-proof">
      {source && marks && positionedCount < bubbles.length && (
        <small className="proof-alignment-note" role="status">
          {positionedCount
            ? "วงสีบางข้อจัดแนวไม่ได้"
            : "จัดแนววงสีไม่ได้ ดูคำตอบในตารางได้"}
        </small>
      )}
      <svg
        viewBox={`${left} ${top} ${right - left} ${bottom - top}`}
        role="img"
        aria-label={label}
      >
        {source ? (
          <image
            href={frame?.display}
            width={width}
            height={height}
            preserveAspectRatio="none"
            onError={onError}
          />
        ) : (
          <SheetContent layout={layout} qr="" marked={rawAnswers} />
        )}
        {marks &&
          bubbles.map((bubble) => {
            const answer = raw.get(bubble.question);
            const key = keyByQuestion.get(bubble.question);
            const readOption = answer?.choice
              ? choices.indexOf(answer.choice)
              : -1;
            const uncertain =
              (answer?.state === "ambiguous" && readOption === bubble.option) ||
              (answer?.state === "multiple" &&
                (answer.fills?.[bubble.option] ?? 0) >= 55);
            const wrong =
              answer?.state === "valid" &&
              readOption === bubble.option &&
              readOption !== key;
            const kind = uncertain
              ? "check"
              : wrong
                ? "wrong"
                : key === bubble.option
                  ? "key"
                  : undefined;
            if (!kind) return null;

            const ring = source
              ? frame?.alignment?.rings.get(bubble)
              : {
                  x: bubble.x,
                  y: bubble.y,
                  rx: bubbleRadius + 0.24,
                  ry: bubbleRadius + 0.24,
                };
            if (!ring) return null;
            return (
              <g
                key={`${bubble.question}-${bubble.option}`}
                data-question={bubble.question}
                data-option={bubble.option}
                aria-hidden="true"
              >
                <ellipse
                  className="proof-marker"
                  data-mark={kind}
                  cx={ring.x}
                  cy={ring.y}
                  rx={ring.rx}
                  ry={ring.ry}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
      </svg>
    </div>
  );
}
